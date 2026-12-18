import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { ID3_BYTE_LIMIT } from '../parser/id3Chapters';
import { readLocalId3Chapters } from '../parser/id3Readers';

const tag = Buffer.from(readFileSync('src/engine/__tests__/fixtures/atp722-id3.base64', 'ascii'), 'base64');

// A padding area can push chapters past a limit. Use an ignored frame instead of zeros
// because an ID3 padding byte terminates the frame list.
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

function handleOver(bytes: Buffer, start = 0) {
  const reads: number[] = [];
  let closed = 0;
  const handle = {
    offset: start as number | null,
    async readBytes(n: number) {
      reads.push(n);
      const from = this.offset ?? 0;
      this.offset = from + n;
      return bytes.subarray(from, from + n);
    },
    close() { closed++; },
  };
  return { handle, reads, closed: () => closed };
}

it('local ID3 reads — opens local and imported files read-only, reading just the header then the remaining tag', async () => {
  for (const uri of ['file:///show.mp3', 'content://audio/1', '/tmp/show.mp3']) {
    const f = handleOver(tag, 21);
    const result = await readLocalId3Chapters(uri, (path) => {
      assert.equal(path, uri.startsWith('/') ? 'file://' + uri : uri);
      return f.handle;
    });
    assert.equal(result?.chapters.length, 13);
    assert.equal(result?.complete, true);
    assert.deepEqual(f.reads, [10, tag.length - 10]);
    assert.equal(f.closed(), 1);
  }
});

it('local ID3 reads — never reads a stream, and an inaccessible file says nothing', async () => {
  let opened = 0;
  for (const uri of ['https://example.org/ep.mp3', 'ftp://server/ep.mp3']) {
    assert.deepEqual(await readLocalId3Chapters(uri, () => { opened++; return handleOver(tag).handle; }),
      { chapters: [], complete: true });
  }
  assert.equal(opened, 0);
  const f = handleOver(tag);
  f.handle.readBytes = async () => { throw new Error('deleted'); };
  assert.equal(await readLocalId3Chapters('/a', () => f.handle), undefined);
  assert.equal(f.closed(), 1);
});

it('local ID3 reads — a tag cut by the byte limit or the end of the file is incomplete', async () => {
  const large = largeTag(ID3_BYTE_LIMIT - tag.length + 200);
  const capped = handleOver(large);
  const list = await readLocalId3Chapters('/a', () => capped.handle);
  assert.ok(list && list.chapters.length > 0 && list.chapters.length < 13);
  assert.equal(list?.complete, false);
  assert.equal(capped.reads.reduce((a, b) => a + b, 0), ID3_BYTE_LIMIT);
  const short = await readLocalId3Chapters('/a', () => handleOver(tag.subarray(0, tag.length - 50)).handle);
  assert.equal(short?.complete, false);
});

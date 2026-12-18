import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { id3TagByteLength, parseId3Chapters } from '../parser/id3Chapters';
import {
  detectSponsorChapters, findSmartSkipTarget, resolveFallbackEpisodeAdSegments,
} from '../playback/smartSkip';

const atp = Buffer.from(readFileSync('src/engine/__tests__/fixtures/atp722-id3.base64', 'ascii'), 'base64');
const bytes = (...values: number[]) => Buffer.from(values);
const str = (text: string) => Buffer.from(text, 'latin1');
const join = (...parts: Buffer[]) => Buffer.concat(parts);
const unknown = 0xffffffff;
function size(n: number, safe = false) {
  if (safe) return bytes(n >> 21, (n >> 14) & 127, (n >> 7) & 127, n & 127);
  const value = Buffer.alloc(4);
  value.writeUInt32BE(n);
  return value;
}
function frame(id: string, data: Buffer, v = 3, flags = 0) {
  return join(str(id), size(data.length, v === 4), bytes(0, flags), data);
}
function chap(key: string, start: number, end = unknown, extra = Buffer.alloc(0), v = 3, flags = 0) {
  return frame('CHAP', join(str(key), bytes(0), size(start), size(end), Buffer.alloc(8, 255), extra), v, flags);
}
function tag(body: Buffer, v = 3, flags = 0) {
  const head = join(str('ID3'), bytes(v, 0, flags), size(body.length, true));
  return v === 4 && (flags & 16) ? join(head, body, str('3DI'), head.subarray(3)) : join(head, body);
}
function table(id: string, keys: string[], flags = 3) {
  return frame('CTOC', join(str(id), bytes(0, flags, keys.length), ...keys.map((k) => str(k + '\0'))));
}
const unsync = (data: Buffer) => str(data.toString('latin1').replace(/\xff/g, '\xff\0'));

it('ATP episode 722 ID3 metadata — matches all 13 ffprobe titles and millisecond boundaries', () => {
  assert.equal(id3TagByteLength(atp.subarray(0, 10)), 2715);
  assert.equal(atp.includes('APIC'), false);
  const chapters = parseId3Chapters(atp);
  assert.deepEqual(chapters.map((c) => [c.startMs, c.endMs, c.title]), [
    [0, 367500, 'Casey’s stressed'],
    [367500, 465500, 'ATP gift memberships'],
    [465500, 570000, 'Casey’s Focus-mode fix'],
    [570000, 817000, 'Secure Exclave exploit'],
    [817000, 1298736, 'New Mac warning indicator'],
    [1298736, 1412500, 'Sponsor: Zocdoc'],
    [1412500, 2288663, 'Siri Recap/Rewind delayed'],
    [2288663, 2406713, 'Sponsor: Claude'],
    [2406713, 6446722, 'Apple, apps, and agents'],
    [6446722, 6577217, 'Sponsor: Aura Frames (code ATP)'],
    [6577217, 7588027, 'A strange truth about AI'],
    [7588027, 7651000, 'Ending theme'],
    [7651000, 9501075, 'FLAME'],
  ]);
  assert.equal(chapters[5].id, 'id3:chp5');
  assert.equal(chapters[5].href, 'https://zocdoc.com/atp');
});

it('ATP episode 722 ID3 metadata — offers all three sponsors to Auto on the normal timeline and only buttons on a known different cut', () => {
  const chapters = parseId3Chapters(atp);
  const duration = 9501.075;
  const sponsors = detectSponsorChapters(chapters, duration);
  assert.deepEqual(sponsors.map((s) => s.sponsor), ['Zocdoc', 'Claude', 'Aura Frames (code ATP)']);
  const input = { chapters, playingDurationSec: duration, clampDurationSec: duration };
  const normal = resolveFallbackEpisodeAdSegments(input);
  for (const ad of sponsors) {
    assert.equal(ad.confidence, 0.92);
    assert.equal(findSmartSkipTarget(ad.startSec + 1, normal.autoSkip, new Set())?.endSec, ad.endSec);
  }
  const variant = resolveFallbackEpisodeAdSegments({ ...input, cachedDurationSec: duration + 60 });
  assert.equal(variant.autoSkip.length, 0);
  assert.equal(variant.possible.length, 3);
});

it('ID3 chapter frames — handles a 2.4 footer, extended header, synchsafe outer and nested sizes, and UTF-8', () => {
  const title = 'Café 🐿 '.repeat(25).trim();
  const nested = frame('TIT2', join(bytes(3), Buffer.from(title + '\0')), 4);
  const body = join(size(6, true), bytes(1, 0), chap('one', 1, 4, nested, 4), chap('two', 6, 7, bytes(), 4));
  const value = tag(body, 4, 0x50);
  assert.equal(id3TagByteLength(value), value.length);
  assert.deepEqual(parseId3Chapters(value).map((c) => c.title), [title, 'Chapter 2']);
  assert.equal(parseId3Chapters(value.subarray(0, -10)).length, 2);
});

it('ID3 chapter frames — decodes v2.3 unsynchronisation before sizes, with an extended header and UTF-16 BOMs', () => {
  const first = frame('TIT2', join(bytes(1, 255, 254), Buffer.from('  雪\0', 'utf16le')));
  const second = frame('TIT2', bytes(1, 254, 255, 0, 65));
  const body = join(size(6), Buffer.alloc(6), chap('a', 255, 300, first), chap('b', 400, 600, second));
  assert.deepEqual(parseId3Chapters(tag(unsync(body), 3, 0xc0)).map((c) => c.title), ['雪', 'A']);
});

it('ID3 chapter frames — unescapes v2.4 frames separately, leaving the next frame intact', () => {
  const text = frame('TIT2', bytes(0, 255, 225), 4);
  const raw = chap('a', 12, 40, text, 4).subarray(10);
  const body = join(frame('CHAP', unsync(raw), 4, 2), chap('b', 80, 120, frame('TIT2', bytes(2, 0, 66), 4), 4));
  assert.deepEqual(parseId3Chapters(tag(body, 4)).map((c) => c.title), ['ÿá', 'B']);
});

it('ID3 chapter frames — filters by top-level CTOC, flattens cycles once, sorts and fills only invalid ends', () => {
  const body = join(chap('a', 60, 58), chap('b', 60, 100), chap('drop', 1),
    chap('c', 5), chap('a', 99), chap('d', 200), chap('unknown', unknown),
    table('nested', ['b', 'root', 'a'], 1), table('root', ['d', 'nested', 'c', 'b', 'unknown']));
  const list = parseId3Chapters(tag(body));
  assert.deepEqual(list.map((c) => [c.id, c.endMs]), [
    ['id3:c', 60], ['id3:b', 100], ['id3:a', 200], ['id3:d', undefined],
  ]);
  assert.deepEqual(parseId3Chapters(tag(join(chap('a', 1), table('empty', [])))), []);
});

it('ID3 chapter frames — ignores malformed pictures and unsafe links, including a UTF-16 WXXX description', () => {
  const extra = join(frame('APIC', str('image')), frame('WOAR', str('file:///private')),
    frame('WXXX', join(bytes(1, 255, 254, 65, 0, 0, 0), str('https://example.org/link\0'))));
  const other = frame('WOAR', str('http://example.org/music'));
  const list = parseId3Chapters(tag(join(chap('a', 1, 2, extra), chap('b', 2, 3, other),
    chap('c', 4, 5, frame('WXXX', str('\0\0javascript:alert(1)'))))));
  assert.deepEqual(list.map((c) => c.href), ['https://example.org/link', 'http://example.org/music', undefined]);
  assert.equal(list[0].imageUrl, undefined);
});

it('ID3 chapter frames — skips encrypted and compressed data, stops at padding and keeps only complete frames', () => {
  for (const v of [3, 4]) {
    const bad = (flag: number) => chap('bad' + flag, 1, 2, bytes(), v, flag);
    const good = chap('good', 5, 8, bytes(), v);
    const value = tag(join(bad(v === 3 ? 128 : 8), bad(v === 3 ? 64 : 4), good, Buffer.alloc(10), good), v);
    assert.deepEqual(parseId3Chapters(value).map((c) => c.id), ['id3:good']);
    assert.equal(parseId3Chapters(tag(join(good, bad(0)), v).subarray(0, -1)).length, 1);
  }
});

it('ID3 chapter frames — rejects invalid headers and hostile lengths and caps a very large list', () => {
  for (const input of [str('no id3 here'), tag(chap('a', 0), 2), atp.subarray(0, 9),
    join(atp.subarray(0, 6), bytes(127, 128, 0, 0))]) {
    assert.equal(id3TagByteLength(input), null);
    assert.deepEqual(parseId3Chapters(input), []);
  }
  for (const body of [join(str('CHAP'), size(unknown), bytes(0, 0)), frame('CHAP', str('no terminator')),
    frame('CHAP', bytes(1, 0)), frame('CTOC', bytes(1, 0, 3, 255)), Buffer.alloc(10000)]) {
    for (const v of [3, 4]) assert.deepEqual(parseId3Chapters(tag(body, v)), []);
  }
  const many = Array.from({ length: 503 }, (_, i) => chap(String(i), i));
  assert.equal(parseId3Chapters(tag(join(...many))).length, 500);
});

const jpeg = bytes(255, 216, 255, 224, 0, 0, 255, 217);
const png = bytes(137, 80, 78, 71, 13, 10, 26, 10, 0);
const imageLimit = 2 * 1024 * 1024;

function picture(data: Buffer, encoding = 0, description = str('Photo\0'), v = 3) {
  return frame('APIC', join(bytes(encoding), str('image/jpeg\0'), bytes(3), description, data), v);
}

it('ID3 pictures — takes only the nested image, skipping Latin-1 and aligned UTF-16 descriptions', () => {
  const wide = join(bytes(255, 254), Buffer.from('Été\0', 'utf16le'));
  const body = join(picture(png), chap('plain', 0), chap('a', 1, 2, picture(jpeg, 0, str('Étude\0'))),
    chap('b', 2, 3, picture(jpeg, 1, wide)), chap('c', 3, 4, picture(jpeg, 2, bytes(0, 65, 0, 0))));
  const chapters = parseId3Chapters(tag(body));
  assert.equal(chapters.length, 4);
  assert.equal('picture' in chapters[0], false);
  for (const chapter of chapters.slice(1)) {
    assert.ok('picture' in chapter);
    assert.deepEqual(chapter.picture, { extension: 'jpg', bytes: jpeg });
  }
});

it('ID3 pictures — trusts the PNG signature over the JPEG MIME field and handles v2.4 UTF-8 descriptions', () => {
  const data = picture(png, 3, Buffer.from('猫\0'), 4);
  const [c] = parseId3Chapters(tag(chap('a', 0, 50, data, 4), 4));
  assert.ok('picture' in c);
  assert.deepEqual(c.picture, { extension: 'png', bytes: png });
});

it('ID3 pictures — rejects unknown, truncated and over-limit images without losing their chapters', () => {
  const full = join(jpeg, Buffer.alloc(imageLimit - jpeg.length));
  const bad = [picture(str('GIF89a')), picture(png.subarray(0, 7)), picture(jpeg, 1, bytes(65, 0)),
    picture(jpeg, 4), picture(join(full, bytes(0)))];
  const body = join(...bad.map((pic, i) => chap(String(i), i, unknown, pic)), chap('ok', 10, 11, picture(full)));
  const chapters = parseId3Chapters(tag(body));
  assert.equal(chapters.length, bad.length + 1);
  for (const c of chapters.slice(0, -1)) assert.equal('picture' in c, false);
  assert.ok('picture' in chapters[bad.length]);
});

it('ID3 pictures — restores unsynchronised JPEG bytes without consuming the following title', () => {
  const data = join(picture(jpeg), frame('TIT2', str('\0Inside')));
  const [c] = parseId3Chapters(tag(unsync(chap('one', 0, 10, data)), 3, 128));
  assert.equal(c.title, 'Inside');
  assert.ok('picture' in c);
  assert.deepEqual(c.picture, { extension: 'jpg', bytes: new Uint8Array(jpeg) });
});

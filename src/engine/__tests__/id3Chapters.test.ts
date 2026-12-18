import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { id3TagByteLength, parseId3Chapters, parseId3Tag } from '../parser/id3Chapters';
import {
  detectSponsorChapters, findSmartSkipTarget, resolveFallbackEpisodeAdSegments,
} from '../playback/smartSkip';
import { chapterSkipRule } from '../parser/chapterSource';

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

it('Smart Skip — a sponsor chapter ends at its own CHAP end, never past the next chapter', () => {
  const chapters = [
    { id: 'id3:a', title: 'Sponsor: Acme', startMs: 10_000, endMs: 30_000 },
    { id: 'id3:b', title: 'Interview', startMs: 90_000 },
    { id: 'id3:c', title: 'Sponsor: Late', startMs: 200_000, endMs: 400_000 },
    { id: 'id3:d', title: 'Outro', startMs: 250_000, endMs: 260_000 },
    { id: 'id3:e', title: 'Sponsor: Last', startMs: 500_000, endMs: 530_000 },
  ];
  const ads = detectSponsorChapters(chapters, 600);
  assert.deepEqual(ads.map((ad) => [ad.startSec, ad.endSec]), [[10, 30], [200, 250], [500, 530]]);
  const auto = resolveFallbackEpisodeAdSegments({ chapters, playingDurationSec: 600, clampDurationSec: 600 }).autoSkip;
  assert.equal(findSmartSkipTarget(45, auto, new Set()), null);
  assert.equal(findSmartSkipTarget(11, auto, new Set())?.endSec, 30);
  // Without an end, the next chapter's start still ends it.
  const open = detectSponsorChapters(chapters.map(({ endMs: _end, ...c }) => c), 600);
  assert.deepEqual(open.map((ad) => [ad.startSec, ad.endSec]), [[10, 90], [200, 250], [500, 600]]);
});

it('Smart Skip — chapters read from other audio offer the Skip Ad button only', () => {
  const chapters = parseId3Chapters(atp);
  const duration = 9501.075;
  const input = { chapters, playingDurationSec: duration, clampDurationSec: duration, chaptersButtonsOnly: true };
  const resolved = resolveFallbackEpisodeAdSegments(input);
  assert.equal(resolved.autoSkip.length, 0);
  assert.equal(resolved.possible.length, 3);
});

it('ID3 chapter frames — ends a title at its terminator and caps titles, ids and links before allocating', () => {
  const long = 'x'.repeat(1024 * 1024);
  const titles = [
    frame('TIT2', join(bytes(0), str('First\0Second'))),
    frame('TIT2', join(bytes(1, 255, 254), Buffer.from('Wide\0junk', 'utf16le'))),
    frame('TIT2', join(bytes(3), Buffer.from('🐿'.repeat(400)))),
    frame('TIT2', join(bytes(0), str(long))),
  ];
  const links = [frame('WOAR', str('https://example.org/' + 'a'.repeat(2028))),
    frame('WOAR', str('https://example.org/' + 'a'.repeat(2029)))];
  const body = join(...titles.map((t, i) => chap('t' + i, i, unknown, i < 2 ? join(t, links[i]) : t)),
    chap('k'.repeat(64), 10), chap('k'.repeat(65), 11));
  const list = parseId3Chapters(tag(body));
  assert.deepEqual(list.slice(0, 2).map((c) => c.title), ['First', 'Wide']);
  assert.equal(Array.from(list[2].title).length, 300);
  assert.equal(list[3].title, 'x'.repeat(300));
  assert.equal(list[0].href?.length, 2048);
  assert.equal(list[1].href, undefined);
  assert.deepEqual(list.slice(4).map((c) => c.id), ['id3:' + 'k'.repeat(64)]);
});

it('ID3 chapter frames — stops indexing at the frame and table-entry budgets', () => {
  // Past the first thousand chapter frames nothing more is indexed, even a new id.
  const repeats = Array.from({ length: 1000 }, () => chap('same', 1));
  assert.deepEqual(parseId3Chapters(tag(join(...repeats, chap('late', 2)))).map((c) => c.id), ['id3:same']);
  // Tables share one budget of child entries: a late root table finds it spent.
  const fillers = Array.from({ length: 4 }, (_, t) =>
    table('t' + t, Array.from({ length: 250 }, (_, i) => 'x' + i), 0));
  assert.equal(parseId3Chapters(tag(join(chap('real', 5), table('root', ['real'])))).length, 1);
  assert.equal(parseId3Chapters(tag(join(chap('real', 5), ...fillers, table('root', ['real'])))).length, 0);
  // An id longer than any real one makes the table unreadable rather than costly.
  assert.equal(parseId3Chapters(tag(join(chap('real', 5), table('root', ['y'.repeat(65), 'real'])))).length, 1);
});

it('ID3 chapter frames — undoes each layer of v2.4 unsynchronisation its own flag declares, keeping JPEG stuffing', () => {
  // JPEG stuffs 0xff with 0x00 itself; decoding once more than encoded would destroy it.
  const stuffed = bytes(255, 216, 255, 224, 0x12, 255, 0, 0x34, 255, 217);
  const apic = join(bytes(0), str('image/jpeg\0'), bytes(3), str('\0'), stuffed);
  const once = chap('once', 0, 10, frame('APIC', apic, 4), 4).subarray(10);
  const twice = chap('twice', 20, 30, frame('APIC', unsync(apic), 4, 2), 4).subarray(10);
  const body = join(frame('CHAP', unsync(once), 4, 2), frame('CHAP', unsync(twice), 4, 2));
  const list = parseId3Chapters(tag(body, 4));
  assert.equal(list.length, 2);
  for (const c of list) assert.deepEqual(c.picture?.bytes, new Uint8Array(stuffed));
});

it('ID3 chapter frames — a list cut at the chapter cap ends its last chapter at the next start and is incomplete', () => {
  const many = Array.from({ length: 499 }, (_, i) => chap('c' + i, i * 1000, (i + 1) * 1000));
  const sponsor = chap('ad', 500_000, unknown, frame('TIT2', join(bytes(0), str('Sponsor: Acme'))));
  const show = chap('show', 530_000);
  const cut = parseId3Tag(tag(join(...many, sponsor, show)));
  assert.equal(cut.complete, false);
  assert.equal(cut.chapters.length, 500);
  const last = cut.chapters[499];
  assert.deepEqual([last.title, last.endMs], ['Sponsor: Acme', 530_000]);
  // Even read on its own, the sponsor never runs to the file's end.
  assert.deepEqual(detectSponsorChapters(cut.chapters, 620).map((ad) => ad.endSec), [530]);
  const whole = parseId3Tag(tag(join(...many.slice(1), sponsor, show)));
  assert.equal(whole.complete, true);
  assert.equal(whole.chapters.length, 500);
});

it('ID3 chapter frames — one frame budget bounds the whole tag, nested chapter frames included', () => {
  const tit2 = frame('TIT2', bytes(0));
  const crowded = join(...Array.from({ length: 2000 }, () => tit2));
  const hostile = tag(join(...Array.from({ length: 40 }, (_, i) => chap('h' + i, i, unknown, crowded))));
  const started = Date.now();
  const parsed = parseId3Tag(hostile);
  assert.equal(parsed.complete, false);
  // 16,384 frame scans reach about the ninth chapter of 40, at 2,000 sub-frames each.
  assert.ok(parsed.chapters.length >= 8 && parsed.chapters.length <= 9, String(parsed.chapters.length));
  assert.ok(Date.now() - started < 1000);
  assert.equal(parseId3Tag(atp).complete, true);
  // Inside a single chapter too: its own frames draw on the same budget.
  const one = tag(chap('only', 0, unknown, join(crowded, crowded, crowded, crowded, crowded, crowded, crowded, crowded, crowded)));
  assert.equal(parseId3Tag(one).complete, false);
});

it('ID3 chapter frames — a frame the parser drops or cannot read leaves the list partial, with nothing for Smart Skip', () => {
  const titled = (text: string) => frame('TIT2', join(bytes(0), str(text)), 4);
  const intro = chap('intro', 0, 60_000, titled('Intro'), 4);
  const sponsor = chap('ad', 60_000, unknown, titled('Sponsor: Acme'), 4);
  const show = chap('show', 90_000, 300_000, titled('Main Show'), 4);
  const raw = (id: string, sizeBytes: number[], data: Buffer) => join(str(id), bytes(...sizeBytes), bytes(0, 0), data);
  const cases = {
    // Neon: a non-synchsafe size byte; Carbon: a length past the tag, a compressed CHAP.
    nonSynchsafe: join(intro, sponsor, raw('TXXX', [0, 0, 1, 0x80], Buffer.alloc(200, 65)), show),
    pastTheTag: join(intro, sponsor, raw('TXXX', [0, 0, 0x7f, 0x7f], Buffer.alloc(20, 65)), show),
    compressed: join(intro, sponsor, chap('show', 90_000, 300_000, titled('Main Show'), 4, 0x08)),
    trailing: join(intro, sponsor, show, str('CHA')),
    // Carbon: an element id longer than 64 bytes, and other malformed chapters and tables.
    longId: join(intro, sponsor, chap('x'.repeat(65), 120_000, unknown, titled('Main Discussion'), 4), show),
    emptyId: join(intro, sponsor, frame('CHAP', join(bytes(0), size(120_000), size(unknown), Buffer.alloc(8)), 4), show),
    shortChap: join(intro, sponsor, frame('CHAP', join(str('cut\0'), size(120_000)), 4), show),
    duplicate: join(intro, sponsor, chap('ad', 120_000, unknown, titled('Second'), 4), show),
    badTable: join(intro, sponsor, show, frame('CTOC', join(str('toc\0'), bytes(3, 2), str('intro\0ad')), 4)),
  };
  for (const [name, body] of Object.entries(cases)) {
    const parsed = parseId3Tag(tag(body, 4));
    assert.equal(parsed.complete, false, name);
    const source = { kind: 'file' as const, uri: 'file:///d.mp3', sizeBytes: 9, partial: true as const };
    const rule = chapterSkipRule(parsed.chapters, source, { uri: source.uri, sizeBytes: () => 9 });
    assert.equal(rule, 'none', name);
    // As the store applies it: no chapters reach Smart Skip, so no auto-skip and no button.
    const resolved = resolveFallbackEpisodeAdSegments({
      chapters: rule === 'none' ? [] : parsed.chapters, playingDurationSec: 300, clampDurationSec: 300,
    });
    assert.deepEqual([resolved.autoSkip, resolved.possible], [[], []], name);
  }
  // A clean tag, with padding and an unread compressed frame outside the chapters, stays complete.
  const clean = parseId3Tag(tag(join(intro, sponsor, show, frame('APIC', Buffer.alloc(20, 1), 4, 0x08), Buffer.alloc(40)), 4));
  assert.equal(clean.complete, true);
  assert.equal(clean.chapters[1].endMs, 90_000);
  assert.equal(parseId3Tag(atp).complete, true);
});

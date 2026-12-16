import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_SEGMENTS_PER_BLOCK, parseShowNotes, showNoteTimestamps } from '../utils/showNotesDocument';
import { assertAsMain, clock, lines, view } from './showNotesViews';

// The review findings of fix/shownotes-glued-v2 (ADR-043): round 3 on 2026-12-15 and the final
// reviews on 2026-12-16 (/Volumes/WT/scratch/spruce/review-shownotes-v2*). Since the final review 3
// a run is repaired all or nothing, so most of these now render exactly as main did.

describe('Show notes safety: review findings of fix/shownotes-glued-v2 (2026-12-15)', () => {
  it('Astra F4, Neon F1: times in prose and in parentheses are no glued list', () => {
    assertAsMain('Doors at 1:00 pm, show at 2:00 pm (3:00 pm Eastern). Replay at 14:30 UTC.');
    assertAsMain('Highlights: (0:00 - Intro), (2:25 - Market Update), (5:10 - Main Street)');
    assertAsMain('We talked about Apple (1:00 or so), Google (1:30 in the clip), Meta (12:00 onward), and Amazon (20:00 wrap).');
  });

  it('Astra F1: past 200 entries a block renders as on main, so Android keeps the paragraph', () => {
    const list = (count: number) => Array.from({ length: count }, (_, i) => `${clock(i * 7)} — Topic ${'abc'[i % 3]}`).join('');
    assert.equal(lines(`Chapters:${list(200)}`).length, 201);
    assertAsMain(`Chapters:${list(201)}`);
    // The cap counts every line and run of the block.
    const two = view(parseShowNotes(`<p>${list(101)}<br><b>More:</b>${list(101)}</p>`, ''));
    assert.equal(two.blocks[0].split('\n').length, 2);
  });

  it('Astra F2, Neon F2: a malformed clock leaves the run as main', () => {
    assertAsMain('0:00 — Intro5:00 — News9:00 — Opinion1:04:45 — 1:1 Coaching', 5_400_000);
    assertAsMain('0:00 — Intro1:00 — Outlook 20261:04:45 — QA1:10:00 — End', 4_500_000);
    assertAsMain('0:00 — Intro1:00 — Part 1:2:25 — Next5:00 — End', 4_500_000);
  });

  it('a time out of order leaves the run as main ("Pushback1:04:45")', () => {
    assertAsMain('0:00 — Intro1:10:00 — Mail1:20:00 — Pushback1:04:45 — Wrap', 7_200_000);
  });

  it('Astra F3: a last time whose title is in the next run leaves its run as main', () => {
    const notes = view(parseShowNotes('<p>0:00 — Intro1:00 — News2:00 — Top.12:25 — <b>Main</b></p>', ''));
    assert.deepEqual(notes, { blocks: ['0:00 — Intro1:00 — News2:00 — Top.12:25 — Main'], times: ['0:00', '12:25'] });
    const spaced = view(parseShowNotes('<p>0:00 — Intro1:00 — News2:00 — Part 13:25 — <b>Main</b></p>', ''));
    assert.deepEqual(spaced.times, ['0:00', '13:25']);
  });

  it('Astra F5: a range across a style or link edge is no entry', () => {
    assert.deepEqual(view(parseShowNotes('<p><b>1:00</b> – 2:00 — Intro3:00 — Next4:00 — End</p>', '')), {
      blocks: ['1:00 – 2:00 — Intro3:00 — Next4:00 — End'],
      times: ['1:00', '2:00'],
    });
    const linked = '<p><a href="https://example.org">10:00</a> to 12:00 — Intro13:00 — Next14:00 — End</p>';
    assert.deepEqual(view(parseShowNotes(linked, '')), {
      blocks: ['[10:00] to 12:00 — Intro13:00 — Next14:00 — End'],
      times: ['12:00'],
    });
  });

  it('Astra F6: a time inside an address after Unicode opening punctuation leaves the run as main', () => {
    assertAsMain('0:00 — Intro1:00 — Main «WWW.example.com/2:00-clip» x3:00 — End');
    assertAsMain('0:00 — Intro1:00 — Main （//cdn.example.com/2:00-clip） x3:00 — End');
  });
});

describe('Show notes safety: final review of fix/shownotes-glued-v2 (2026-12-16)', () => {
  it('Astra F2: Japanese bullets are no glue, and an address after one stays whole', () => {
    assertAsMain('・1:00 受付 ・2:00 開演 ・3:00 終演');
    // Only ASCII glues: a list glued in another script renders as main.
    assertAsMain('0:00 — 前言2:25 — 市场5:10 — 结束');
    assertAsMain('0:00 — Вступление2:25 — Рынок5:10 — Итог');
    assertAsMain('0:00 - A 1:00 - शुरू2:00 - C');
    assertAsMain('0:00 — Intro1:00 — Main ・www.example.com/2:00-clip x3:00 — End');
  });

  it('Astra (final 2) F1: an emoji with its variation selector is no glue, and an address after one stays whole', () => {
    assertAsMain('▶️0:00 Intro ▶️1:00 News ▶️2:00 Interview ▶️15:00 Outro');
    assertAsMain('0:00 Intro 1:00 News ➡️www.example.com/clip2:00-preview');
  });

  it('Astra (final 2) F2: a two-digit time after a symbol leaves the run as main ("€5" + "8:00")', () => {
    assertAsMain('0:00 — Intro1:00 — Budget2:00 — Lunch for €58:00 — Wrap', 3_600_000);
    assertAsMain('0:00 — Intro1:00 — Budget20:00 — Lunch for €25:00 — Wrap', 3_600_000);
    assertAsMain('0:00 — Intro1:00 — Main2:00 — Q and A (12:25) and "13:30"');
  });

  it('Astra F1: a block of more segments than the cap shows as plain text, so Android keeps it', () => {
    const many = `${'0:00 '.repeat(32_765)}0:00-A1:00-B2:00-C`;
    for (const doc of [parseShowNotes(undefined, many, 3_600_000), parseShowNotes(`<p>${many}</p>`, '', 3_600_000)]) {
      // Lengths first: a failing deep compare of 65,536 segments takes minutes to print.
      assert.deepEqual(doc.blocks.map((block) => block.segments.length), [1]);
      assert.deepEqual(doc.blocks[0].segments, [{ type: 'text', value: many, index: 0 }]);
    }
    const full = 'x 0:00 '.repeat(MAX_SEGMENTS_PER_BLOCK / 2).trim();
    const over = parseShowNotes(`<p>${full}</p><p>${full} x 0:00</p><p>0:00 Intro</p>`, '');
    assert.deepEqual(over.blocks.map((block) => block.segments.length), [MAX_SEGMENTS_PER_BLOCK, 1, 2]);
    assert.deepEqual(over.blocks[1].segments, [{ type: 'text', value: `${full} x 0:00`, index: MAX_SEGMENTS_PER_BLOCK }]);
    // Indices run on through the document, so the highlight finds the next block's time.
    assert.deepEqual(showNoteTimestamps(over).slice(-1), [{ index: MAX_SEGMENTS_PER_BLOCK + 1, ms: 0 }]);
    const styled = parseShowNotes(`<p>${'<b>a</b>b'.repeat(MAX_SEGMENTS_PER_BLOCK / 2 + 1)}</p>`, '');
    assert.equal(styled.blocks[0].segments.length, 1);
    assert.deepEqual(styled.blocks[0].segments, [{ type: 'text', value: 'ab'.repeat(MAX_SEGMENTS_PER_BLOCK / 2 + 1), index: 0 }]);
  });
});

describe('Show notes safety: final review 3 of fix/shownotes-glued-v2 (2026-12-16)', () => {
  it('F1: a curly quote before a time leaves the run as main', () => {
    assertAsMain('0:00 — Welcome to “The Show”10:00 — Interview1:04:45 — Wrap', 5_400_000);
  });

  it('F2: a straight quote is no glue ("6\'5" + "8:00")', () => {
    assertAsMain("0:00 — Intro1:00 — Draft picks2:00 — Playing center at 6'58:00 — Wrap", 3_600_000);
  });

  it('F3: workout prose is no list', () => {
    assertAsMain('We ran 4x1:00 fast, 3x2:00 steady and 2x3:00 easy.');
  });

  it('F4: chained numbered titles leave the run as main', () => {
    assertAsMain('0:00 — Intro1:00 — Part 12:25 — Why we left Web35:00 — Alternatives8:00 — Wrap');
  });
});

describe('Show notes safety: final review 4 of fix/shownotes-glued-v2 (2026-12-16)', () => {
  it('F1: a repair that would pass the segment cap gives way to main, links and styles kept', () => {
    const doc = parseShowNotes(`<p><b>${'3:00 '.repeat(1997)}</b>0:00-A1:00-B2:00-C</p>`, '');
    const segments = doc.blocks[0].segments;
    assert.equal(segments.length, 3996);
    assert.deepEqual(segments[0], { type: 'timestamp', value: '3:00', ms: 180_000, index: 0, bold: true });
    assert.ok(!segments.some((segment) => segment.value.includes('\n')));
    // A repair that just fits stays.
    const fits = parseShowNotes(`<p><b>x ${'3:00 '.repeat(1996)}</b>0:00-A1:00-B2:00-C</p>`, '');
    assert.equal(fits.blocks[0].segments.length, MAX_SEGMENTS_PER_BLOCK);
    assert.equal(fits.blocks[0].segments.at(-1)?.value, '-C');
    // Main at exactly the cap is still main.
    const atCap = parseShowNotes(`<p><b>${'3:00 '.repeat(1999)}</b>0:00-A1:00-B2:00-C</p>`, '');
    assert.equal(atCap.blocks[0].segments.length, MAX_SEGMENTS_PER_BLOCK);
    assert.equal(atCap.blocks[0].segments.at(-1)?.value, '-A1:00-B2:00-C');
    // Past the cap on main too, the block is main's text, flat.
    const flat = parseShowNotes(`<p><i>${'3:00 '.repeat(2001)}</i>0:00-A1:00-B2:00-C</p>`, '');
    assert.deepEqual(flat.blocks[0].segments, [{ type: 'text', value: `${'3:00 '.repeat(2001)}0:00-A1:00-B2:00-C`, index: 0 }]);
    // Styles carry through: an italic run stays italic.
    assert.deepEqual(parseShowNotes('<p><i>0:00 — A</i></p>', '').blocks[0].segments[0], {
      type: 'timestamp', value: '0:00', ms: 0, index: 0, italic: true,
    });
  });

  it('F3: a malformed clock anywhere leaves the run as main', () => {
    assertAsMain('0:00 — Intro1:00 — News2:00 — Interview3::30 — Wrap');
    assertAsMain('0:00 — Intro1:00 — At 3::30 we start2:00 — Wrap');
  });

  it('F4: a token with "www." anywhere is opaque', () => {
    assertAsMain('0:00 — Welcome1:00 — Reading:www.biblegateway.com/passage/?search=John3:16-18');
  });

  it('F5: any run of dashes between two clocks is a range, also across a style edge', () => {
    for (const dashes of [' -- ', ' – — ', '—']) {
      const notes = view(parseShowNotes(`<p><b>0:00</b>${dashes}1:00 - Intro2:00 - News3:00 - Outro</p>`, ''));
      assert.deepEqual(notes.blocks, [`0:00${dashes}1:00 - Intro2:00 - News3:00 - Outro`], dashes);
    }
  });
});


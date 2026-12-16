import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { tokenizeShowNotes } from '../utils/formatters';
import { MAX_SEGMENTS_PER_BLOCK, MAX_SHOW_NOTES_CHARS, parseShowNotes, ShowNotesDocument, showNoteTimestamps } from '../utils/showNotesDocument';
import { ATP_720_SHOW_NOTES_HTML } from './fixtures/atp720ShowNotes';
import { WELL_FORMED_DURATION_MS, WELL_FORMED_PLAIN_NOTES, WELL_FORMED_SHOW_NOTES_HTML } from './fixtures/gluedShowNotes';
import { WELL_FORMED_SNAPSHOT } from './fixtures/wellFormedShowNotesSnapshot';

// The glued-list repair (ADR-043) must leave every other note as main rendered it, keep out of
// addresses, and stay linear on hostile input. Finding ids are from review round 2 of
// fix/shownotes-glued-times (/Volumes/WT/scratch/spruce/review-shownotes-r2).

const TEN_MINUTES_MS = 600_000;

/** Each block as one string (links in [brackets]), and every timestamp's text. */
function view(doc: ShowNotesDocument) {
  return {
    blocks: doc.blocks.map((block) => block.segments.map((s) => (s.type === 'url' ? `[${s.value}]` : s.value)).join('')),
    times: doc.blocks.flatMap((block) => block.segments).filter((s) => s.type === 'timestamp').map((s) => s.value),
  };
}

/** The lines of a one-paragraph note. */
function lines(paragraph: string, durationMs?: number): string[] {
  const { blocks } = view(parseShowNotes(`<p>${paragraph}</p>`, '', durationMs));
  assert.equal(blocks.length, 1);
  return blocks[0].split('\n');
}

/** A one-paragraph note renders as main did: main's tokenizer on its text, unchanged. */
function assertAsMain(paragraph: string, durationMs?: number) {
  const { blocks } = parseShowNotes(`<p>${paragraph}</p>`, '', durationMs);
  assert.equal(blocks.length, 1);
  const pieces = (segments: { type: string; value: string }[]) => segments.map((s) => `${s.type}:${s.value}`);
  assert.deepEqual(pieces(blocks[0].segments), pieces(tokenizeShowNotes(paragraph, durationMs)));
}

describe('Show notes safety: notes without a glued list render exactly as on main', () => {
  it('matches main on well-formed notes, handles, @05:00, odd URLs, ports, queries, code and emails', () => {
    assert.deepEqual(parseShowNotes(ATP_720_SHOW_NOTES_HTML, '').blocks, WELL_FORMED_SNAPSHOT.atp720);
    const html = WELL_FORMED_SHOW_NOTES_HTML;
    assert.deepEqual(parseShowNotes(html, '', WELL_FORMED_DURATION_MS).blocks, WELL_FORMED_SNAPSHOT.html);
    assert.deepEqual(parseShowNotes(html, '').blocks, WELL_FORMED_SNAPSHOT.htmlNoDuration);
  });

  it('matches main on plain-text notes', () => {
    const plain = WELL_FORMED_PLAIN_NOTES;
    assert.deepEqual(parseShowNotes(undefined, plain, WELL_FORMED_DURATION_MS).blocks, WELL_FORMED_SNAPSHOT.plain);
    assert.deepEqual(parseShowNotes(undefined, plain).blocks, WELL_FORMED_SNAPSHOT.plainNoDuration);
  });
});

describe('Show notes safety: round-2 findings that touch rendering', () => {
  it('Neon F1, Carbon F2, Astra F14: thousands of handles and emails never throw', () => {
    for (const unit of ['@ ', 'a@b ', 'a@b.co ', '@x1:00 ']) {
      const input = unit.repeat(Math.ceil(MAX_SHOW_NOTES_CHARS / unit.length));
      assert.doesNotThrow(() => parseShowNotes(`<p>${input}</p>`, '', TEN_MINUTES_MS));
      assert.doesNotThrow(() => parseShowNotes(undefined, input, TEN_MINUTES_MS));
    }
    const list = lines(`${'a@b.co '.repeat(30_000)}0:00 — Intro2:25 — Main5:10 — End`);
    assert.deepEqual(list.slice(-3), ['0:00 — Intro', '2:25 — Main', '5:10 — End']);
  });

  it('Neon F2, Astra F15: a glued sentence or heading before the list is no address', () => {
    assert.deepEqual(lines('Our guests are arguing about it.Chapters:0:00 — Welcome3:10 — Mortgage Math5:00 — Rates'), [
      'Our guests are arguing about it.Chapters:', '0:00 — Welcome', '3:10 — Mortgage Math', '5:00 — Rates',
    ]);
    assert.deepEqual(lines('0:00 — Intro.Why?2:25 — Answer5:10 — More'), ['0:00 — Intro.Why?', '2:25 — Answer', '5:10 — More']);
    assert.deepEqual(lines('Wait...Timestamps:0:00 — Intro3:10 — Main6:00 — End'), [
      'Wait...Timestamps:', '0:00 — Intro', '3:10 — Main', '6:00 — End',
    ]);
  });

  it('Neon F3, Carbon F5, Astra F19: handles keep main’s links; no entry starts inside one', () => {
    assert.deepEqual(view(parseShowNotes('<p>The quiz starts @05:00; picks from @alice—12:30.</p>', '')).times, ['05:00', '12:30']);
    assert.deepEqual(view(parseShowNotes('<p>0:00 – Intro<br>2:25–@guest</p>', '')).times, ['0:00', '2:25']);
    assert.deepEqual(lines('0:00 — Intro1:00 — Guest @alice2:00 — Picks3:00 — Outro'), [
      '0:00 — Intro', '1:00 — Guest @alice2:00 — Picks', '3:00 — Outro',
    ]);
  });

  it('Neon F5, Carbon F3, Astra F16: no break inside an upper-case or protocol-relative URL', () => {
    assert.deepEqual(lines('0:00 — Intro1:00 — Clips HTTPS://example.com/p/2:00-intro and //cdn.example.com/3:00-clip here4:00 — End'), [
      '0:00 — Intro', '1:00 — Clips HTTPS://example.com/p/2:00-intro and //cdn.example.com/3:00-clip here', '4:00 — End',
    ]);
    assert.deepEqual(lines('0:00 — A1:00 — Http://youtu.be/a?t=2:00 — Part 1 (WWW.example.com/b?t=3:00-clip) x4:00 — End'), [
      '0:00 — A', '1:00 — Http://youtu.be/a?t=2:00 — Part 1 (WWW.example.com/b?t=3:00-clip) x', '4:00 — End',
    ]);
    assert.deepEqual(lines('0:00 — A1:00 — Mirror ("//cdn.example.com/3:00-clip") x4:00 — End'), [
      '0:00 — A', '1:00 — Mirror ("//cdn.example.com/3:00-clip") x', '4:00 — End',
    ]);
  });

  it('Carbon F6: a URL in angle brackets stays whole, and main still links the time after it', () => {
    const notes = view(parseShowNotes('<p>Link: &lt;https://example.com/a&gt;0:00 — Intro3:10 — Main5:00 — End7:00 — Bye</p>', ''));
    assert.deepEqual(notes.blocks[0].split('\n'), ['Link: <[https://example.com/a]>0:00 — Intro', '3:10 — Main', '5:00 — End', '7:00 — Bye']);
    assert.deepEqual(notes.times, ['0:00', '3:10', '5:00', '7:00']);
  });

  it('Astra F2: a clock cut by a link gives no clickable prefix', () => {
    const cut = '0:00 — A2:00 — B5:00 — Intro1:06<a href="https://example.org">:01</a> — End';
    assert.deepEqual(view(parseShowNotes(`<p>${cut}</p>`, '', TEN_MINUTES_MS)), {
      blocks: ['0:00 — A\n2:00 — B\n5:00 — Intro1:06[:01] — End'],
      times: ['0:00', '2:00', '5:00'],
    });
    // Cut by a style edge, "1:05:00" is one clock: its "05:00" in a repaired run never links.
    const styled = view(parseShowNotes('<p>Mix <b>1:</b>05:00 — Next1:06:00 — A1:07:00 — B1:08:00 — C</p>', '', 7_200_000));
    assert.deepEqual(styled.times, ['1:06:00', '1:07:00', '1:08:00']);
  });

  it('Astra F17: a scheme later in a token makes the whole token opaque', () => {
    assert.deepEqual(lines('0:00 - Intro1:00 - Visit example.net/watch?t=2:00-clip&next=https://x.org then3:00 - End5:00 - Out'), [
      '0:00 - Intro', '1:00 - Visit example.net/watch?t=2:00-clip&next=[https://x.org] then', '3:00 - End', '5:00 - Out',
    ]);
  });

  it('Astra F18: a domain glued to the next time keeps its ending', () => {
    assert.deepEqual(lines('0:00 - Visit spruce.Fm2:25 - Main5:10 - End'), ['0:00 - Visit spruce.Fm', '2:25 - Main', '5:10 - End']);
  });

  it('Astra F20: a range with narrow no-break spaces is no entry', () => {
    assert.deepEqual(lines('0:00 - Intro1:00 - Main 3:00\u202f–\u202f4:00 - Gym5:00 - Out'), [
      '0:00 - Intro', '1:00 - Main 3:00\u202f–\u202f4:00 - Gym', '5:00 - Out',
    ]);
  });

  it('never changes a link’s text, even when it holds a glued list', () => {
    const html = '<p>See <a href="https://example.org/ep">0:00 — A2:25 — B5:10 — C</a> now</p>';
    assert.deepEqual(view(parseShowNotes(html, '')), { blocks: ['See [0:00 — A2:25 — B5:10 — C] now'], times: [] });
  });

  it('Astra F23: a link right after a time keeps the time linked', () => {
    const html = '<p>0:00<a href="https://example.org/i">Intro</a><br>2:25<a href="https://example.org/m">Main</a></p>';
    assert.deepEqual(view(parseShowNotes(html, '')).times, ['0:00', '2:25']);
  });
});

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

  it('Astra F2: a malformed clock in a title leaves the time before it whole', () => {
    const notes = view(parseShowNotes('<p>0:00 — Intro5:00 — News9:00 — Opinion1:04:45 — 1:1 Coaching</p>', '', 5_400_000));
    assert.deepEqual(notes.blocks[0].split('\n'), ['0:00 — Intro', '5:00 — News', '9:00 — Opinion', '1:04:45 — 1:1 Coaching']);
    assert.deepEqual(notes.times, ['0:00', '5:00', '9:00', '1:04:45']);
  });

  it('Neon F2: a malformed clock in a repaired line never links, whole or in part', () => {
    const notes = view(parseShowNotes('<p>0:00 — Intro1:00 — Outlook 20261:04:45 — Q&amp;A1:10:00 — End</p>', '', 4_500_000));
    assert.deepEqual(notes.blocks[0].split('\n'), ['0:00 — Intro', '1:00 — Outlook 20261:04:45 — Q&A', '1:10:00 — End']);
    assert.deepEqual(notes.times, ['0:00', '1:00', '1:10:00']);
    const split = view(parseShowNotes('<p>0:00 — Intro1:00 — Part 1:2:25 — Next5:00 — End</p>', '', 4_500_000));
    assert.deepEqual(split.times, ['0:00', '1:00', '5:00']);
  });

  it('a time out of order in a repaired line never links its tail ("Pushback1:04:45")', () => {
    const notes = view(parseShowNotes('<p>0:00 — Intro1:10:00 — Mail1:20:00 — Pushback1:04:45 — Wrap</p>', '', 7_200_000));
    assert.deepEqual(notes.blocks[0].split('\n'), ['0:00 — Intro', '1:10:00 — Mail', '1:20:00 — Pushback1:04:45 — Wrap']);
    assert.deepEqual(notes.times, ['0:00', '1:10:00', '1:20:00']);
  });

  it('Astra F3: every clock in a repaired line is checked for an ambiguous start, entry or not', () => {
    const notes = view(parseShowNotes('<p>0:00 — Intro1:00 — News2:00 — Top.12:25 — <b>Main</b></p>', ''));
    assert.deepEqual(notes.blocks[0].split('\n'), ['0:00 — Intro', '1:00 — News', '2:00 — Top.12:25 — Main']);
    assert.deepEqual(notes.times, ['0:00', '1:00', '2:00']);
    // Spaced, with nothing after it to show a shorter reading: it links as on main.
    const spaced = view(parseShowNotes('<p>0:00 — Intro1:00 — News2:00 — Part 13:25 — <b>Main</b></p>', ''));
    assert.deepEqual(spaced.times, ['0:00', '1:00', '2:00', '13:25']);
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

  it('Astra F6: no break inside an address after Unicode opening punctuation', () => {
    assert.deepEqual(lines('0:00 — Intro1:00 — Main «WWW.example.com/2:00-clip» x3:00 — End'), [
      '0:00 — Intro', '1:00 — Main «WWW.example.com/2:00-clip» x', '3:00 — End',
    ]);
    assert.deepEqual(lines('0:00 — Intro1:00 — Main （//cdn.example.com/2:00-clip） x3:00 — End'), [
      '0:00 — Intro', '1:00 — Main （//cdn.example.com/2:00-clip） x', '3:00 — End',
    ]);
  });
});

describe('Show notes safety: final review of fix/shownotes-glued-v2 (2026-12-16)', () => {
  it('Astra F2: Japanese bullets are no glue, and an address after one stays whole', () => {
    assertAsMain('・1:00 受付 ・2:00 開演 ・3:00 終演');
    assert.deepEqual(lines('0:00 — Intro1:00 — Main ・www.example.com/2:00-clip x3:00 — End'), [
      '0:00 — Intro', '1:00 — Main ・www.example.com/2:00-clip x', '3:00 — End',
    ]);
  });

  it('Astra F1: a block of more segments than the cap shows as plain text, so Android keeps it', () => {
    const many = `${'0:00 '.repeat(32_765)}0:00-A1:00-B2:00-C`;
    // The text as it would show: the glued list at the end keeps its restored breaks.
    const shown = `${'0:00 '.repeat(32_765).trimEnd()}\n0:00-A\n1:00-B\n2:00-C`;
    for (const doc of [parseShowNotes(undefined, many, 3_600_000), parseShowNotes(`<p>${many}</p>`, '', 3_600_000)]) {
      // Lengths first: a failing deep compare of 65,536 segments takes minutes to print.
      assert.deepEqual(doc.blocks.map((block) => block.segments.length), [1]);
      assert.deepEqual(doc.blocks[0].segments, [{ type: 'text', value: shown, index: 0 }]);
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

/** "m:ss" under an hour, "h:mm:ss" after. */
function clock(seconds: number): string {
  const ss = String(seconds % 60).padStart(2, '0');
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}:${ss}`;
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}:${ss}`;
}

describe('Show notes safety: hostile input stays fast', () => {
  /** Far above a linear pass over 100 KB on Node, far below a quadratic one. */
  const BUDGET_MS = 1_000;
  const SIZE = 100_000;
  const inputs = [
    ' '.repeat(SIZE),
    '9'.repeat(SIZE),
    '1:'.repeat(SIZE / 2),
    `${':'.repeat(SIZE)}1`,
    `${'9'.repeat(SIZE)}:00 - x`,
    `${'0'.repeat(SIZE / 2)}:${'0'.repeat(SIZE / 2)}`,
    `0:00 - A 1:00${' '.repeat(SIZE)}- x2:00 - y`,
    '1:00 -'.repeat(SIZE / 6),
    '1:00\u202f–\u202f2:00 '.repeat(SIZE / 11),
    'a1:00 — b'.repeat(SIZE / 9),
    '12:34 — x'.repeat(SIZE / 9),
    '@'.repeat(SIZE),
    '@1:00 — x'.repeat(SIZE / 9),
    '://'.repeat(SIZE / 3),
    `https://${'a'.repeat(SIZE)}`,
    `https://example.com/${'1:00-'.repeat(SIZE / 5)}`,
    `www.${'a.'.repeat(SIZE / 2)}com/1:00`,
    '//a1:00 — x '.repeat(SIZE / 12),
    `${'1 '.repeat(SIZE / 2)}:00`,
  ];

  it('reads 100 KB of spaces, digits, colons, handles and URLs within the budget', () => {
    parseShowNotes('<p>0:00 — A1:00 — B2:00 — C</p>', '');
    for (const input of inputs) {
      const started = performance.now();
      parseShowNotes(`<p>${input}</p>`, '', TEN_MINUTES_MS);
      parseShowNotes(undefined, input);
      const elapsed = performance.now() - started;
      assert.ok(elapsed < BUDGET_MS, `${elapsed.toFixed(0)} ms on ${JSON.stringify(input.slice(0, 16))}…`);
    }
  });

  it('reads a 5,000-entry glued list within the budget and shows it as plain text', () => {
    const ENTRIES = 5_000;
    const list = ['Chapters:'];
    for (let i = 0; i < ENTRIES; i++) list.push(`${clock(i * 7)} — Topic ${'abc'[i % 3]}`);
    const started = performance.now();
    parseShowNotes(`<p>${list.join('')}</p>`, '');
    const elapsed = performance.now() - started;
    assert.ok(elapsed < BUDGET_MS, `took ${elapsed.toFixed(0)} ms`);
    // Past the entry cap it renders as on main, and main's tail reads pass the segment cap.
    const notes = parseShowNotes(`<p>${list.join('')}</p>`, '');
    assert.deepEqual(notes.blocks[0].segments, [{ type: 'text', value: list.join(''), index: 0 }]);
  });

  it('Astra F1: 32,768 glued entries in one plain-text block add no segment', () => {
    const line = '0:00-A1:00-B2:00-C3:00-D';
    const doc = parseShowNotes(undefined, line + `\nX${line}`.repeat(8191), 3_600_000);
    assert.deepEqual(doc.blocks.map((block) => block.segments.length), [2]);
  });
});

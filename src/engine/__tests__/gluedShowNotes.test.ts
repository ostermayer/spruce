import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseShowNotes, ShowNotesDocument } from '../utils/showNotesDocument';
import { GLUED_EPISODE_DURATION_MS, GLUED_SHOW_NOTES_HTML, REPORTED_GLUED_NOTES } from './fixtures/gluedShowNotes';
import { assertAsMain } from './showNotesViews';

// Regression tests: hosts that strip every line break (anchor.fm) glue a timestamp list into one
// line. The notes view puts a break back before each entry of a run whose every clock is an
// unmistakable entry, and leaves every other run exactly as main rendered it (ADR-043).

const HOUR_MS = 3_600_000;

/** The first block's lines (links in [brackets]) and every timestamp as [text, ms]. */
function view(doc: ShowNotesDocument) {
  const segments = doc.blocks.flatMap((block) => block.segments);
  const text = (doc.blocks[0]?.segments ?? []).map((s) => (s.type === 'url' ? `[${s.value}]` : s.value)).join('');
  return {
    lines: text.split('\n'),
    times: segments.filter((s) => s.type === 'timestamp').map((s) => [s.value, s.ms]),
  };
}

function paragraph(html: string, durationMs?: number) {
  return view(parseShowNotes(html.startsWith('<') ? html : `<p>${html}</p>`, '', durationMs));
}

/** [text, ms] for each clock, read as written. */
function at(...clocks: string[]): [string, number][] {
  return clocks.map((clock) => {
    const fields = clock.split(':').map(Number);
    return [clock, fields.reduce((seconds, field) => seconds * 60 + field, 0) * 1000];
  });
}

const FIXTURE_LINES = [
  'Builders and lenders cannot agree on where prices go next, and our guests are arguing about it.' +
    'Grab the newsletter: [https://example.com/letter]Chapters:',
  '0:00 — Welcome & Headlines',
  '3:10 — Mortgage Math',
  '12:48 — Why Lumber Costs Bite',
  '19:05 — Credit Behind the Boom',
  '27:40 — Abroad in the UK',
  '36:12 — Permit Backlogs',
  '44:59 — Who Said What?',
  '53:30 — Two Plans',
  '1:04:45 — The Pushback',
  '1:10:20 — Mail & Merch',
];
const FIXTURE_TIMES = at('0:00', '3:10', '12:48', '19:05', '27:40', '36:12', '44:59', '53:30', '1:04:45', '1:10:20');

describe('Glued show notes: the reported notes', () => {
  it('puts each entry of the listener’s notes on its own line and links every time', () => {
    const expected = {
      lines: ['0:00 — Intro', '2:25 — Market Update', '5:10 — Main Street Struggles', '9:40 — Listener Questions'],
      times: at('0:00', '2:25', '5:10', '9:40'),
    };
    assert.deepEqual(view(parseShowNotes(undefined, REPORTED_GLUED_NOTES, HOUR_MS)), expected);
    assert.deepEqual(paragraph(REPORTED_GLUED_NOTES, HOUR_MS), expected);
  });

  it('shows prose, the bare link and the heading, then one line per chapter (Jack Mallers style)', () => {
    const doc = parseShowNotes(GLUED_SHOW_NOTES_HTML, '', GLUED_EPISODE_DURATION_MS);
    assert.equal(doc.blocks.length, 1);
    assert.deepEqual(view(doc), { lines: FIXTURE_LINES, times: FIXTURE_TIMES });
  });

  it('keeps the duration rule: a time past the end stays text, and its line still breaks', () => {
    assert.deepEqual(paragraph(GLUED_SHOW_NOTES_HTML, 3_900_000), { lines: FIXTURE_LINES, times: FIXTURE_TIMES.slice(0, 9) });
  });
});

describe('Glued show notes: what a repaired list looks like', () => {
  it('takes a dash, an en dash or an em dash between each time and its title', () => {
    assert.deepEqual(paragraph('0:00—Intro2:25 – Market5:10-Main'), {
      lines: ['0:00—Intro', '2:25 – Market', '5:10-Main'],
      times: at('0:00', '2:25', '5:10'),
    });
    // Any Unicode space may stand around the dash, or before the first time.
    assert.deepEqual(paragraph('Chapters:\u00a00:00\u00a0—\u00a0Intro1:00\u202f—\u202fNews2:00 — End').lines, [
      'Chapters:', '0:00\u00a0—\u00a0Intro', '1:00\u202f—\u202fNews', '2:00 — End',
    ]);
  });

  it('glues each later time to an ASCII letter or ASCII closing punctuation', () => {
    for (const end of ['.', ',', '!', '?', ')', ']']) {
      assert.deepEqual(paragraph(`0:00 - A1:00 - B${end}2:00 - C`).lines, ['0:00 - A', '1:00 - B' + end, '2:00 - C'], end);
    }
  });

  it('lets the first time start the line, follow a space, glue or a heading’s colon', () => {
    assert.deepEqual(paragraph('10:00 — A12:00 — B15:00 — C'), {
      lines: ['10:00 — A', '12:00 — B', '15:00 — C'],
      times: at('10:00', '12:00', '15:00'),
    });
    assert.deepEqual(paragraph('Chapters: 10:00 — A12:00 — B15:00 — C').lines, ['Chapters:', '10:00 — A', '12:00 — B', '15:00 — C']);
    assert.deepEqual(paragraph('Chapters:0:00 — A2:25 — B5:10 — C').lines, ['Chapters:', '0:00 — A', '2:25 — B', '5:10 — C']);
    assert.deepEqual(paragraph('See the notes.0:00 - A1:00 - B2:00 - C').lines, ['See the notes.', '0:00 - A', '1:00 - B', '2:00 - C']);
  });

  it('keeps a glued two-digit time whose shorter reading would break the order', () => {
    assert.deepEqual(paragraph('0:00 — A2:25 — B12:25 — C15:00 — D'), {
      lines: ['0:00 — A', '2:25 — B', '12:25 — C', '15:00 — D'],
      times: at('0:00', '2:25', '12:25', '15:00'),
    });
  });

  it('reads a leading zero the same either way', () => {
    assert.deepEqual(paragraph('00:00 — Intro01:15 — Next02:30 — End'), {
      lines: ['00:00 — Intro', '01:15 — Next', '02:30 — End'],
      times: at('00:00', '01:15', '02:30'),
    });
    assert.deepEqual(paragraph('00:00 — Intro.01:15 — Next02:30 — End').lines, ['00:00 — Intro.', '01:15 — Next', '02:30 — End']);
  });

  it('repairs a glued line between real line breaks, and a list after a styled heading', () => {
    const plain = parseShowNotes(undefined, 'Intro\n0:00 — A2:25 — B5:10 — C\nOutro');
    assert.deepEqual(view(plain).lines, ['Intro', '0:00 — A', '2:25 — B', '5:10 — C', 'Outro']);
    assert.deepEqual(paragraph('<p><b>Chapters:</b>0:00 — Intro2:25 — Market5:10 — Main</p>').lines, [
      'Chapters:', '0:00 — Intro', '2:25 — Market', '5:10 — Main',
    ]);
  });
});

/** One-run notes with a single doubtful clock: each renders exactly as main did. */
const AS_MAIN: [string, string, number?][] = [
  ['two entries', 'Two entries: 0:00 — Intro2:25 — Main'],
  ['a later time after a space', 'Spaced: 0:00 - A 5:00 - B 7:00 - C'],
  ['"Part 1" + "2:25" after a space', '0:00 — Intro1:15 — Part 12:25 — Next5:00 — End'],
  ['a spaced two-digit time (DeepSeek F2)', '0:00 — Intro1:30 — Setup 12:45 — Q and A 20:00 — End'],
  ['a last time with no title (DeepSeek F3)', '0:00 — Intro1:00 — Setup2:00 — Main Part 12:25'],
  ['a two-digit first time glued to text ("Top1" + "0:00")', 'Top10:00 — Intro12:00 — A15:00 — B'],
  ['a shorter reading that fits ("Web3" + "2:25")', '0:00 — Intro1:00 — Web32:25 — Crypto5:00 — End'],
  ['a first time later than the next', 'Season 10:00 — Intro2:25 — A5:10 — B7:00 — C'],
  ['a decimal number before a leading zero (Neon F3)', '0:00 — Intro1:00 — The Rise of Web 3.02:25 — Next5:00 — End'],
  ['a decimal comma before a leading zero', '0:00 — Intro1:00 — Industrie 4,02:25 — Next5:00 — End'],
  ['a three-digit lead', '0:00 — Intro1:00 — Top 102:25 — Next5:00 — End'],
  ['a one-digit field, a field of 60 or more', '0:00 — Intro1:00 — Mix 1:2:10 — ratio2:00 — A1:75 — Bad3:00 — B', HOUR_MS],
  ['a fourth field', '0:00 — A1:00 — B1:06:01:05 — C'],
  ['a glued one-digit field', '0:00 — A1:00 — B1:2:10 — C'],
  ['a glued field of 60 or more', '0:00 — A1:00 — B2:75 — C'],
  ['a time out of order', '0:00 — A5:00 — B5:00 — C9:00 — D'],
  ['falling times', '9:00 — A5:00 — B2:00 — C1:00 — D'],
  ['a space separator', '0:00 Intro1:00 Budget2:00 Lunch'],
  ['a colon separator', '0:00: Intro1:00: News2:00: End'],
  ['a pipe separator', '0:00 | Intro1:00 | News2:00 | End'],
  ['a colon after no word', 'Times (UTC):0:00 — A1:00 — B2:00 — C'],
  ['colon, pipe and space separators', 'Chapters: 0:00—Intro2:25 Market 5:10|Main7:00–Close9:00-End10:30: Wrap'],
  ['a time as a title', '0:00 — A1:00 — 2:00 — B3:00 — C'],
  ['a time followed by text ("2:25pm")', '0:00 — A2:25pm talk5:10 — B7:00 — C'],
  ['a range', '0:00 - Intro1:00 - Hours 2:00 to 3:00 - lunch4:00 - Talks6:00 - End'],
  ['a closing quote before a two-digit time', '0:00 — A1:00 — B2:00 — "Top"12:25 — End'],
  ['a time inside a URL', '0:00 — Intro1:00 — Watch https://example.com/clip2:00-preview'],
  ['a time inside a www. address', '0:00 — Intro1:00 — Watch www.example.com/clip2:00-preview'],
  ['a time inside an upper-case WWW. address', '0:00 — Intro1:00 — Watch WWW.example.com/clip2:00-preview'],
  ['a time inside a // address', '0:00 — Intro1:00 — Watch //cdn.example.com/clip2:00-preview'],
  ['a time inside an address in brackets', '0:00 — Intro1:00 — Watch (www.example.com/clip2:00-preview)'],
  ['a time inside a // address in brackets', '0:00 — Intro1:00 — Watch (//cdn.example.com/clip2:00-preview)'],
  ['a time inside an address in guillemets', '0:00 — Intro1:00 — Watch «www.example.com/clip2:00-preview»'],
  ['a time inside a // address in guillemets', '0:00 — Intro1:00 — Watch «//cdn.example.com/clip2:00-preview»'],
];

describe('Glued show notes: all or nothing, one doubtful clock leaves the run as main', () => {
  for (const [label, notes, durationMs] of AS_MAIN) {
    it(`renders as main: ${label}`, () => assertAsMain(notes, durationMs));
  }

  it('renders as main when the glue is anything but an ASCII letter or closing punctuation', () => {
    const quotes = ['"', "'", '’', '”', '…'];
    const openers = ['(', '[', '{', '«', '‹', '“', '‘', '„', '「', '（'];
    const symbols = ['*', '•', '・', '▪', '→', '─', '☆', '✓', '①', '€', '️', 'é', 'Ж', '言', ' '];
    for (const glue of [...quotes, ...openers, ...symbols]) assertAsMain(`0:00 - A1:00 - B${glue}2:00 - C`);
  });

  it('renders a run as main when a style edge cuts a clock, and keeps the other runs as main', () => {
    assert.deepEqual(paragraph('0:00 — Intro<b>Part 1</b>2:25 — Next5:00 — End8:00 — Out9:30 — Bye'), {
      lines: ['0:00 — IntroPart 12:25 — Next5:00 — End8:00 — Out9:30 — Bye'],
      times: at('0:00', '2:25'),
    });
    assert.deepEqual(paragraph('0:00 — Intro<b>Part 1:</b>2:25 — Next5:00 — End8:00 — Out9:30 — Bye'), {
      lines: ['0:00 — IntroPart 1:2:25 — Next5:00 — End8:00 — Out9:30 — Bye'],
      times: at('0:00', '2:25'),
    });
  });
});

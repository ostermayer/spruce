import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseShowNotes, ShowNotesDocument } from '../utils/showNotesDocument';
import { GLUED_EPISODE_DURATION_MS, GLUED_SHOW_NOTES_HTML, REPORTED_GLUED_NOTES } from './fixtures/gluedShowNotes';

// Regression tests: hosts that strip every line break (anchor.fm) glue a timestamp list into one
// line. The notes view puts a break back before each entry of an unmistakable list (ADR-043).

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

describe('Glued show notes: an ambiguous start is neither split nor linked', () => {
  it('leaves "Part 1" + "2:25" (shown as "Part 12:25") in the entry before it', () => {
    assert.deepEqual(paragraph('0:00 — Intro1:15 — Part 12:25 — Next5:00 — End'), {
      lines: ['0:00 — Intro', '1:15 — Part 12:25 — Next', '5:00 — End'],
      times: at('0:00', '1:15', '5:00'),
    });
    assert.deepEqual(paragraph('0:00 — Intro1:00 — Web32:25 — Crypto5:00 — End'), {
      lines: ['0:00 — Intro', '1:00 — Web32:25 — Crypto', '5:00 — End'],
      times: at('0:00', '1:00', '5:00'),
    });
    const late = paragraph('0:00 — A1:00 — B2:00 — C3:00 — D4:00 — E5:00 — F6:00 — Part 17:25 — G9:00 — H');
    assert.deepEqual(late.lines.slice(-2), ['6:00 — Part 17:25 — G', '9:00 — H']);
    assert.deepEqual(late.times, at('0:00', '1:00', '2:00', '3:00', '4:00', '5:00', '6:00', '9:00'));
  });

  it('treats a digit in the styled run before a time as the title’s last character', () => {
    assert.deepEqual(paragraph('0:00 — Intro<b>Part 1</b>2:25 — Next5:00 — End8:00 — Out9:30 — Bye'), {
      lines: ['0:00 — IntroPart 12:25 — Next', '5:00 — End', '8:00 — Out', '9:30 — Bye'],
      times: at('0:00', '5:00', '8:00', '9:30'),
    });
    assert.deepEqual(paragraph('0:00 — Intro<b>Part 1:</b>2:25 — Next5:00 — End8:00 — Out9:30 — Bye'), {
      lines: ['0:00 — IntroPart 1:2:25 — Next', '5:00 — End', '8:00 — Out', '9:30 — Bye'],
      times: at('0:00', '5:00', '8:00', '9:30'),
    });
  });

  it('gives a two-digit first entry after text no break, but one at the start of a line', () => {
    assert.deepEqual(paragraph('Season 10:00 — Intro2:25 — A5:10 — B7:00 — C'), {
      lines: ['Season 10:00 — Intro', '2:25 — A', '5:10 — B', '7:00 — C'],
      times: at('2:25', '5:10', '7:00'),
    });
    assert.deepEqual(paragraph('10:00 — A12:00 — B15:00 — C'), {
      lines: ['10:00 — A', '12:00 — B', '15:00 — C'],
      times: at('10:00', '12:00', '15:00'),
    });
    // Glued to a title, the first two-digit time could be "Top1" + "0:00".
    assert.deepEqual(paragraph('Top10:00 — Intro2:25 — A5:10 — B7:00 — C'), {
      lines: ['Top10:00 — Intro', '2:25 — A', '5:10 — B', '7:00 — C'],
      times: at('2:25', '5:10', '7:00'),
    });
  });

  it('splits a two-digit time when its shorter reading would break the order', () => {
    assert.deepEqual(paragraph('0:00 — A2:25 — B12:25 — C15:00 — D'), {
      lines: ['0:00 — A', '2:25 — B', '12:25 — C', '15:00 — D'],
      times: at('0:00', '2:25', '12:25', '15:00'),
    });
  });

  it('reads a spaced two-digit time whole, unless the next entry shows the shorter reading (DeepSeek F2)', () => {
    assert.deepEqual(paragraph('0:00 — Intro1:30 — Setup 12:45 — Q&amp;A 20:00 — End'), {
      lines: ['0:00 — Intro', '1:30 — Setup', '12:45 — Q&A', '20:00 — End'],
      times: at('0:00', '1:30', '12:45', '20:00'),
    });
    assert.deepEqual(paragraph('Chapters: 10:00 — A12:00 — B15:00 — C').lines, ['Chapters:', '10:00 — A', '12:00 — B', '15:00 — C']);
    // The next entry is the next time with a title of its own, not a range in a title.
    assert.deepEqual(paragraph('0:00 — Intro1:30 — Setup 12:45 — Hours 2:00-3:00 Q&amp;A 20:00 — End'), {
      lines: ['0:00 — Intro', '1:30 — Setup', '12:45 — Hours 2:00-3:00 Q&A', '20:00 — End'],
      times: at('0:00', '1:30', '12:45', '2:00', '3:00', '20:00'),
    });
    // A next entry at the same time breaks the order of the whole reading.
    assert.deepEqual(paragraph('0:00 — Intro1:15 — Part 12:25 — Next 12:25 — End'), {
      lines: ['0:00 — Intro', '1:15 — Part 12:25 — Next', '12:25 — End'],
      times: at('0:00', '1:15', '12:25'),
    });
    // Nothing after it shows a shorter reading, so it links as on main (DeepSeek F3).
    assert.deepEqual(paragraph('0:00 — Intro1:00 — Setup2:00 — Main Part 12:25'), {
      lines: ['0:00 — Intro', '1:00 — Setup', '2:00 — Main Part 12:25'],
      times: at('0:00', '1:00', '2:00', '12:25'),
    });
  });

  it('never makes a start ambiguous for a leading zero, which reads the same either way', () => {
    assert.deepEqual(paragraph('00:00 — Intro01:15 — Next02:30 — End'), {
      lines: ['00:00 — Intro', '01:15 — Next', '02:30 — End'],
      times: at('00:00', '01:15', '02:30'),
    });
    assert.deepEqual(paragraph('00:00 — Intro.01:15 — Next02:30 — End').lines, ['00:00 — Intro.', '01:15 — Next', '02:30 — End']);
  });

  it('lets a decimal number keep the leading zero after it (Neon F3)', () => {
    assert.deepEqual(paragraph('0:00 — Intro1:00 — The Rise of Web 3.02:25 — Next5:00 — End'), {
      lines: ['0:00 — Intro', '1:00 — The Rise of Web 3.02:25 — Next', '5:00 — End'],
      times: at('0:00', '1:00', '5:00'),
    });
    assert.deepEqual(paragraph('0:00 — Intro1:00 — Industrie 4,02:25 — Next5:00 — End').times, at('0:00', '1:00', '5:00'));
  });

  it('never shortens a lead of three digits into a time', () => {
    assert.deepEqual(paragraph('0:00 — Intro1:00 — Top 102:25 — Next5:00 — End'), {
      lines: ['0:00 — Intro', '1:00 — Top 102:25 — Next', '5:00 — End'],
      times: at('0:00', '1:00', '5:00'),
    });
  });
});

describe('Glued show notes: only an unmistakable list is repaired', () => {
  it('needs three entries, one of them glued', () => {
    assert.deepEqual(paragraph('Two entries: 0:00 — Intro2:25 — Main'), {
      lines: ['Two entries: 0:00 — Intro2:25 — Main'],
      times: at('0:00'),
    });
    assert.deepEqual(paragraph('Spaced: 0:00 - A 5:00 - B 7:00 - C').lines, ['Spaced: 0:00 - A 5:00 - B 7:00 - C']);
    // A heading is no title: a first entry glued to it does not count.
    assert.deepEqual(paragraph('Chapters:0:00 - A 5:00 - B 7:00 - C'), {
      lines: ['Chapters:0:00 - A 5:00 - B 7:00 - C'],
      times: at('0:00', '5:00', '7:00'),
    });
    assert.deepEqual(paragraph('See the notes.0:00 - A 5:00 - B 7:00 - C').lines, ['See the notes.0:00 - A 5:00 - B 7:00 - C']);
  });

  it('takes as glue a letter of any script, a digit or closing punctuation, never opening punctuation', () => {
    for (const end of ['.', ',', '!', '?', ')', ']', '’', '”', '…', '"', "'"]) {
      assert.deepEqual(paragraph(`0:00 - A 1:00 - B${end}2:00 - C`).lines, ['0:00 - A', `1:00 - B${end}`, '2:00 - C'], end);
    }
    for (const start of ['(', '[', '{', '«', '‹', '“', '‘', '„', '「', '（', '*', '•', '・', '▪', '→', '─', '☆', '✓', '①', ' "', " '"]) {
      assert.equal(paragraph(`0:00 - A 1:00 - B${start}2:00 - C`).lines.length, 1, start);
    }
    assert.deepEqual(paragraph('0:00 — 前言2:25 — 市场5:10 — 结束').lines, ['0:00 — 前言', '2:25 — 市场', '5:10 — 结束']);
    assert.deepEqual(paragraph('0:00 — Вступление2:25 — Рынок5:10 — Итог').lines, ['0:00 — Вступление', '2:25 — Рынок', '5:10 — Итог']);
    // A Hindi title can end in a vowel sign, a combining mark.
    assert.deepEqual(paragraph('0:00 - A 1:00 - शुरू2:00 - C').lines, ['0:00 - A', '1:00 - शुरू', '2:00 - C']);
  });

  it('needs strictly increasing times; a time out of order is no entry', () => {
    assert.deepEqual(paragraph('0:00 — A5:00 — B5:00 — C9:00 — D').lines, ['0:00 — A', '5:00 — B5:00 — C', '9:00 — D']);
    assert.deepEqual(paragraph('9:00 — A5:00 — B2:00 — C1:00 — D').lines, ['9:00 — A5:00 — B2:00 — C1:00 — D']);
  });

  it('takes a dash, en or em dash, colon, pipe or space after the time, and a title', () => {
    assert.deepEqual(paragraph('Chapters: 0:00—Intro2:25 Market 5:10|Main7:00–Close9:00-End10:30: Wrap'), {
      lines: ['Chapters:', '0:00—Intro', '2:25 Market', '5:10|Main', '7:00–Close', '9:00-End', '10:30: Wrap'],
      times: at('0:00', '2:25', '5:10', '7:00', '9:00', '10:30'),
    });
    // A time whose "title" is the next time has none of its own.
    assert.deepEqual(paragraph('0:00 — A1:00 | 2:00 — B3:00 — C').lines, ['0:00 — A1:00 |', '2:00 — B', '3:00 — C']);
    assert.deepEqual(paragraph('0:00 — A2:25pm talk5:10 — B7:00 — C').lines, ['0:00 — A2:25pm talk', '5:10 — B', '7:00 — C']);
  });

  it('reads times whole: no entry from a bad field, a fourth field or a one-digit field', () => {
    assert.deepEqual(paragraph('0:00 — Intro1:00 — Mix 1:2:10 — ratio2:00 — A1:75 — Bad3:00 — B', HOUR_MS), {
      lines: ['0:00 — Intro', '1:00 — Mix 1:2:10 — ratio', '2:00 — A1:75 — Bad', '3:00 — B'],
      times: at('0:00', '1:00', '2:00', '3:00'),
    });
    assert.deepEqual(paragraph('0:00 — A1:00 — B1:06:01:05 — C2:00 — D').lines, ['0:00 — A', '1:00 — B1:06:01:05 — C', '2:00 — D']);
  });

  it('never starts an entry at either end of a range', () => {
    assert.deepEqual(paragraph('0:00 - Intro1:00 - Hours 2:00 to 3:00 - lunch4:00 - Talks6:00 - End').lines, [
      '0:00 - Intro', '1:00 - Hours 2:00 to 3:00 - lunch', '4:00 - Talks', '6:00 - End',
    ]);
  });

  it('repairs a glued line between real line breaks, and a list after a styled heading', () => {
    const plain = parseShowNotes(undefined, 'Intro\n0:00 — A2:25 — B5:10 — C\nOutro');
    assert.deepEqual(view(plain).lines, ['Intro', '0:00 — A', '2:25 — B', '5:10 — C', 'Outro']);
    assert.deepEqual(paragraph('<p><b>Chapters:</b>0:00 — Intro2:25 — Market5:10 — Main</p>').lines, [
      'Chapters:', '0:00 — Intro', '2:25 — Market', '5:10 — Main',
    ]);
  });
});

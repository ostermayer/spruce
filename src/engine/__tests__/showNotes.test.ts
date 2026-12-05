import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { stripHtmlToText } from '../utils/formatters';
import {
  activeShowNoteTimestampIndex,
  MAX_SHOW_NOTES_CHARS,
  parseShowNotes,
  ShowNotesDocument,
  showNoteTimestamps,
} from '../utils/showNotesDocument';
import { ATP_720_SHOW_NOTES_HTML } from './fixtures/atp720ShowNotes';

// Regression tests for SN: show notes flattened nested HTML lists (ATP 720 report).

/** One line per block: kind|depth|marker|text, with links in [brackets]. */
function outline(doc: ShowNotesDocument): string[] {
  return doc.blocks.map((block) => {
    const text = block.segments
      .map((s) => (s.type === 'url' ? `[${s.value}]` : s.value))
      .join('');
    return `${block.kind}|${block.depth}|${block.marker ?? ''}|${text}`;
  });
}

function allSegments(doc: ShowNotesDocument) {
  return doc.blocks.flatMap((block) => block.segments);
}

describe('SN show notes keep nested lists like a browser', () => {
  const atp = parseShowNotes(ATP_720_SHOW_NOTES_HTML, '');

  it('renders the ATP 720 notes as a nested list with one block per item', () => {
    assert.deepEqual(outline(atp), [
      'listItem|0|•|Pre-show: Marco’s Thanksgiving hack',
      'listItem|1|◦|[EasyDNS]',
      'listItem|0|•|Follow-up:',
      'listItem|1|◦|Marco’s theory about Face Unlock',
      'listItem|2|–|[Secure exclaves]',
      'listItem|2|–|[John on L4 microkernel]',
      'listItem|2|–|[More John on the L4]',
      'listItem|1|◦|[Jetty Pro] updates',
      'listItem|2|–|[SimCity’s copy protection scheme]',
      'listItem|1|◦|[BBC smart TV app announces 4K UHD support forthcoming on Apple TV] (via Mike Tendler and others)',
      'listItem|0|•|[Apple glasses rumors]',
      'listItem|0|•|Ask ATP:',
      'listItem|1|◦|How do apps update themselves when open? (via Johnny “Decimal” Noble)',
      'listItem|1|◦|Is software harder than hardware? (via Ammar)',
      'listItem|0|•|[Members-only] ATP Overtime: Does anyone really want a giant, foldable iPad?',
      'listItem|1|◦|[Apple is still working on it]',
      'listItem|1|◦|[Surface Studio]',
      'listItem|1|◦|[Wacom Cintiq]',
      'paragraph|0||Sponsored by:',
      'listItem|0|•|[Uncommon Goods]: Get 15% off your next gift.',
      'listItem|0|•|[Masterclass]: Learn from the world’s best. Video lessons that inspire.',
      'listItem|0|•|[Factor]: Healthy Eating, Made Easy.',
      'paragraph|0||[Become a member] for ATP Overtime, ad-free episodes, member specials, and our early-release, unedited “bootleg” feed!',
    ]);
  });

  it('keeps link targets, link text and trailing text as separate segments', () => {
    const jetty = atp.blocks[7].segments;
    assert.deepEqual(
      jetty.map((s) => [s.type, s.value, s.href]),
      [
        ['url', 'Jetty Pro', 'https://hypercritical.co/jetty-pro/'],
        ['text', ' updates', undefined],
      ]
    );
    assert.equal(atp.blocks[1].segments[0].href, 'https://easydns.com/blog/2026/11/27/easydns-data-breach/');
  });

  it('never leaks source newlines or stray spaces into segments', () => {
    for (const segment of allSegments(atp)) {
      assert.ok(!segment.value.includes('\n'), JSON.stringify(segment.value));
    }
    for (const block of atp.blocks) {
      assert.ok(!block.segments[0].value.startsWith(' '));
      assert.ok(!block.segments[block.segments.length - 1].value.endsWith(' '));
    }
  });

  it('marks italic text and numbers every segment in reading order', () => {
    const overtime = atp.blocks[14].segments;
    assert.deepEqual(
      overtime.filter((s) => s.italic).map((s) => s.value),
      ['really']
    );
    assert.deepEqual(
      allSegments(atp).map((s) => s.index),
      allSegments(atp).map((_, i) => i)
    );
  });
});

describe('SN show notes paragraphs, line breaks and headings', () => {
  it('turns <p> into paragraphs, <br> into a line break and <br><br> into a paragraph break', () => {
    const doc = parseShowNotes(
      '<p>First line<br>\n   second line</p>\n\n<p>Para <b>two</b>\n</p><p>One<br><br>Two</p>',
      ''
    );
    assert.deepEqual(outline(doc), [
      'paragraph|0||First line\nsecond line',
      'paragraph|0||Para two',
      'paragraph|0||One',
      'paragraph|0||Two',
    ]);
    assert.deepEqual(
      doc.blocks[1].segments.map((s) => [s.value, s.bold ?? false]),
      [
        ['Para ', false],
        ['two', true],
      ]
    );
  });

  it('marks headings and continues text after a nested list at the item depth', () => {
    const doc = parseShowNotes(
      '<h2>Links</h2><ul><li>Parent<ul><li>Child</li></ul>tail text</li></ul>',
      ''
    );
    assert.deepEqual(outline(doc), [
      'heading|0||Links',
      'listItem|0|•|Parent',
      'listItem|1|◦|Child',
      'listItem|0||tail text',
    ]);
  });

  it('numbers ordered lists from their start attribute and nests them', () => {
    const doc = parseShowNotes('<ol start="3"><li>a</li><li>b<ol><li>c</li></ol></li></ol>', '');
    assert.deepEqual(outline(doc), ['listItem|0|3.|a', 'listItem|0|4.|b', 'listItem|1|1.|c']);
    assert.ok(doc.blocks.every((block) => block.ordered === true));
  });

  it('closes an unclosed <li> at the next item or the end of the list', () => {
    const doc = parseShowNotes('<ul><li>One<li>Two</ul><p>After</p>', '');
    assert.deepEqual(outline(doc), ['listItem|0|•|One', 'listItem|0|•|Two', 'paragraph|0||After']);
  });

  it('ignores layout tags inside comments when choosing how to treat newlines', () => {
    const doc = parseShowNotes('One\n\nTwo<!-- <p>ignored</p> -->', '');
    assert.deepEqual(outline(doc), ['paragraph|0||One', 'paragraph|0||Two']);
  });

  it('keeps newlines in text that has only inline tags', () => {
    const doc = parseShowNotes('Line one\nLine two <a href="https://example.com/">site</a>', '');
    assert.deepEqual(outline(doc), ['paragraph|0||Line one\nLine two [site]']);
  });
});

describe('SN show notes links, entities and hidden content', () => {
  it('drops script, style and comments', () => {
    const doc = parseShowNotes(
      '<p>Hi<script>alert("x <p>")</script><style>p { color: red }</style><!-- note --> there</p>',
      ''
    );
    assert.deepEqual(outline(doc), ['paragraph|0||Hi there']);
  });

  it('decodes entities in text and link targets', () => {
    const doc = parseShowNotes(
      '<p>Tom &amp; Jerry &#8220;quoted&#8221; &lt;tag&gt; <a href="https://example.com/?a=1&amp;b=2">go</a></p>',
      ''
    );
    assert.deepEqual(outline(doc), ['paragraph|0||Tom & Jerry “quoted” <tag> [go]']);
    assert.equal(doc.blocks[0].segments[1].href, 'https://example.com/?a=1&b=2');
  });

  it('shows non-web links as plain text and image-only links as their address', () => {
    const doc = parseShowNotes(
      '<p><a href="mailto:hi@example.com">Mail us</a> or <a href="javascript:alert(1)">run</a></p>' +
        '<p><a href="https://example.com/support"><img src="https://example.com/b.png"></a></p>',
      ''
    );
    assert.deepEqual(outline(doc), [
      'paragraph|0||Mail us or run',
      'paragraph|0||[https://example.com/support]',
    ]);
  });

  it('does not end a tag at a ">" inside a quoted attribute', () => {
    const doc = parseShowNotes('<p><a title="x > y" href="https://example.com/">Read</a> on</p>', '');
    assert.deepEqual(outline(doc), ['paragraph|0||[Read] on']);
    assert.equal(doc.blocks[0].segments[0].href, 'https://example.com/');
  });

  it('hides everything after an unclosed script, but not after an unclosed head', () => {
    assert.deepEqual(outline(parseShowNotes('<p>Visible</p><script>alert(1)', '')), [
      'paragraph|0||Visible',
    ]);
    assert.deepEqual(outline(parseShowNotes('<head><title>T</title><p>Body</p>', '')), [
      'paragraph|0||Body',
    ]);
  });

  it('keeps an unfinished tag as text instead of dropping the rest', () => {
    const doc = parseShowNotes('<p>if x<y then 5 <3 you', '');
    assert.deepEqual(outline(doc), ['paragraph|0||if x<y then 5 <3 you']);
  });

  it('returns no blocks for empty or invisible input', () => {
    assert.deepEqual(parseShowNotes(undefined, '').blocks, []);
    assert.deepEqual(parseShowNotes('   \n ', '').blocks, []);
    assert.deepEqual(parseShowNotes('<p> </p><ul><li></li></ul><br>', '').blocks, []);
  });
});

describe('SN show notes timestamps', () => {
  const doc = parseShowNotes(
    '<ul><li>00:00 Intro</li><li>Topic at 12:30 and not 99:00</li></ul>',
    '',
    3_600_000
  );

  it('finds timestamps inside list items and bounds them by the episode length', () => {
    const timestamps = showNoteTimestamps(doc);
    assert.deepEqual(
      timestamps.map((t) => t.ms),
      [0, 750_000]
    );
    const segments = allSegments(doc);
    for (const t of timestamps) {
      assert.equal(segments[t.index].type, 'timestamp');
      assert.equal(segments[t.index].ms, t.ms);
    }
    assert.ok(segments.some((s) => s.type === 'text' && s.value.includes('99:00')));
  });

  it('highlights the timestamp the playhead most recently passed', () => {
    const timestamps = showNoteTimestamps(doc);
    assert.equal(activeShowNoteTimestampIndex(timestamps, 800_000), timestamps[1].index);
    assert.equal(activeShowNoteTimestampIndex(timestamps, 10_000), timestamps[0].index);
    assert.equal(activeShowNoteTimestampIndex([], 10_000), -1);
  });
});

describe('SN show notes plain-text fallback', () => {
  it('splits paragraphs on blank lines and turns "- ", "* " and "• " lines into list items', () => {
    const doc = parseShowNotes(
      undefined,
      'Intro line\nsecond line\n\n- first\n* second https://example.com\n• third\nOutro\n\n\n\nEnd'
    );
    assert.deepEqual(outline(doc), [
      'paragraph|0||Intro line\nsecond line',
      'listItem|0|•|first',
      'listItem|0|•|second [https://example.com]',
      'listItem|0|•|third',
      'paragraph|0||Outro',
      'paragraph|0||End',
    ]);
  });

  it('prefers the HTML over the plain fallback', () => {
    const doc = parseShowNotes('<p>From HTML</p>', 'From plain');
    assert.deepEqual(outline(doc), ['paragraph|0||From HTML']);
  });
});

describe('SN show notes stay fast on hostile input', () => {
  it('caps the input size', () => {
    const doc = parseShowNotes(`<p>${'a'.repeat(MAX_SHOW_NOTES_CHARS * 2)}</p>`, '');
    const length = allSegments(doc).reduce((sum, s) => sum + s.value.length, 0);
    assert.ok(length <= MAX_SHOW_NOTES_CHARS);
    assert.ok(length > MAX_SHOW_NOTES_CHARS - 10);
  });

  it('parses pathological markup in linear time', () => {
    const inputs = [
      '<a'.repeat(100_000),
      '<script>'.repeat(30_000),
      `<p>https://example.com/${')'.repeat(200_000)}</p>`,
      `<a href="x ${'a="b '.repeat(40_000)}">x</a>`,
      '<ul>'.repeat(50_000) + '<li>deep',
    ];
    for (const input of inputs) {
      const started = Date.now();
      parseShowNotes(input, '');
      assert.ok(Date.now() - started < 2_000, `slow on ${input.slice(0, 12)}`);
    }
  });
});

describe('SN stripHtmlToText collapses markup whitespace', () => {
  it('puts each ATP 720 list item on its own line with no blank lines', () => {
    const text = stripHtmlToText(ATP_720_SHOW_NOTES_HTML);
    const lines = text.split('\n');
    assert.equal(lines.length, 23);
    assert.ok(!text.includes('\n\n'));
    assert.deepEqual(lines.slice(0, 4), [
      '• Pre-show: Marco’s Thanksgiving hack',
      '• EasyDNS',
      '• Follow-up:',
      '• Marco’s theory about Face Unlock',
    ]);
    assert.equal(lines[7], '• Jetty Pro updates');
    assert.equal(lines[14], '• Members-only ATP Overtime: Does anyone really want a giant, foldable iPad?');
    assert.equal(lines[18], 'Sponsored by:');
  });

  it('keeps paragraph and <br><br> breaks, and newlines inside text (chapter lists)', () => {
    assert.equal(stripHtmlToText('<p>A</p>\n\n<p>B<br>\n<br>C</p>'), 'A\nB\n\nC');
    assert.equal(
      stripHtmlToText('<p>Intro</p>\n00:00 Start\n05:00 Topic'),
      'Intro\n00:00 Start\n05:00 Topic'
    );
    assert.equal(stripHtmlToText('Line 1\n\n\n\nLine 2'), 'Line 1\n\nLine 2');
  });

  it('keeps newlines beside inline tags, so bold chapter titles still parse', () => {
    assert.equal(
      stripHtmlToText('00:00 <b>Intro</b>\n05:00 <b>Topic</b>'),
      '00:00 Intro\n05:00 Topic'
    );
    assert.equal(stripHtmlToText('<ul>\n<li>\n  Item\n</li>\n</ul>'), '• Item');
  });

  it('drops whitespace on both sides of a <br>', () => {
    assert.equal(stripHtmlToText('A\n<br>\nB'), 'A\nB');
  });

  it('removes WebVTT timing tags and stays linear on unfinished tags', () => {
    assert.equal(stripHtmlToText('<00:00:01.000><c>Hello</c> <00:00:01.500><c>world</c>'), 'Hello world');
    const started = Date.now();
    stripHtmlToText('<p '.repeat(32_000));
    stripHtmlToText('<a'.repeat(100_000));
    assert.ok(Date.now() - started < 2_000);
  });
});

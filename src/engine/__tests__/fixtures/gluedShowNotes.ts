/**
 * Show notes whose host removed every line break (Spotify for Podcasters / anchor.fm does
 * this, as on the Jack Mallers Show): prose, a bare link and a chapter list run together in
 * one paragraph. Invented text in the shape of a real feed.
 */
export const GLUED_SHOW_NOTES_HTML =
  '<p>Builders and lenders cannot agree on where prices go next, and our guests are arguing about it.' +
  'Grab the newsletter: <a href="https://example.com/letter">https://example.com/letter</a>' +
  'Chapters:0:00 — Welcome &amp; Headlines3:10 — Mortgage Math12:48 — Why Lumber Costs Bite' +
  '19:05 — Credit Behind the Boom27:40 — Abroad in the UK36:12 — Permit Backlogs' +
  '44:59 — Who Said What?53:30 — Two Plans1:04:45 — The Pushback1:10:20 — Mail &amp; Merch</p>';

/** 1:15:00, longer than the last entry. */
export const GLUED_EPISODE_DURATION_MS = 4_500_000;

/** The listener's report, as the notes arrived (plain text, no HTML). */
export const REPORTED_GLUED_NOTES =
  '0:00 — Intro2:25 — Market Update5:10 — Main Street Struggles9:40 — Listener Questions';

/**
 * Notes laid out with real breaks, and near misses that are no glued list (two entries, none
 * glued, out of order, ambiguous or opaque starts). The notes view must render all of them
 * exactly as main did before the glued-list fix (fixtures/wellFormedShowNotesSnapshot.ts).
 */
export const WELL_FORMED_SHOW_NOTES_HTML = [
  '<p>This week: how small towns pay for their libraries.</p>',
  '<p>Chapters:<br>0:00 — Intro<br>4:12 — Budget Basics<br>15:30 — The Bond Vote<br>1:02:05 — Listener Mail</p>',
  '<ul><li>00:00 Cold open</li><li>05:45 - Interview</li><li>12:10 | Wrap-up</li></ul>',
  '<p>Follow @spruceapp and @alice_b. Picks from @alice—12:30 and @bob—25:10. The quiz starts @05:00; answers @12:30.</p>',
  '<p>0:00 – Intro<br>2:25–@guest<br>4:00 — Q&amp;A with @host</p>',
  '<p>Clips: HTTPS://example.com/01:00-intro and Http://youtu.be/aaa?t=0:00 — Part 1, mirror ' +
    '//cdn.example.com/2:00-clip and (www.Example.com/b?t=3:00).</p>',
  '<p>Hosts: spruce.fm:443, localhost:8080/x, 127.0.0.1:3000 and https://example.com/a?b=1&amp;t=2:30.</p>',
  '<p>Deep links: https://youtu.be/x?t=1:02:03, https://example.org/x?t=0:00-1:00,2:00-3:00 and ' +
    '&lt;https://example.com/a&gt;(12:30).</p>',
  '<p>Code: foo.Bar, React.Component, fmt.Println(), window.AudioContext and <code>json.Marshal(v)</code>.</p>',
  '<p>Mail team.Lead@example.com, host1:00@example.com or <a href="mailto:x@example.com">x@example.com</a>.</p>',
  '<p>Links: <a href="https://example.org/library">Library report</a>, more at https://example.org/notes. ' +
    'It went well.Then it rained.</p>',
  '<p>0:00<a href="https://example.org/i">Intro</a><br>2:25<a href="https://example.org/m">Main</a></p>',
  '<p>Recorded 10:00 - 12:00 on Monday; skip to 4:00 - the best part. We met at 10:30 and 11:45pm.</p>',
  '<p>Ratios 1:2:10 and 1:3:15, Psalm 119:75 — faithfulness, at 1:75, 19:60, 1:60:00 and 0:59.</p>',
  '<p>Two entries: 0:00 — Intro2:25 — Main</p>',
  '<p>Spaced: 0:00 - A 5:00 - B 7:00 - C</p>',
  '<p>Out of order: 9:00 - Stray0:00 - First2:00 - Second</p>',
  '<p>Split: Intro 1:06<b>:01</b> - Closing, then <b>Part 1</b>2:25 — Main Topic</p>',
  '<p>Handles: Follow us @myshow0:00 — Intro5:00 — Guest @alice12:00 — Outro</p>',
  '<p>Season 10:00 — Intro2:25 — A5:10 — B</p>',
  '<p>Cut clock: Intro1:06<a href="https://example.org">:01</a> — End</p>',
  '<p>Link: &lt;https://example.com/a&gt;0:00 — Intro3:10 — Main</p>',
  '<p>Range: 0:00 - Intro1:00 - Main 3:00\u202f–\u202f4:00 - Gym</p>',
].join('');

export const WELL_FORMED_PLAIN_NOTES = [
  'Intro line',
  '0:00 - Start',
  '5:00 - Middle',
  '',
  'See https://example.com/a.b for more. Ends at 70:00.',
  'Follow @spruceapp; quiz @05:00; HTTPS://example.com/01:00-intro and //cdn.example.com/2:00-clip',
  'Code: foo.Bar, React.Component; mail team.Lead@example.com; spruce.fm:443/x?t=1:00',
  '- 00:00 Cold open',
  '- 05:45 - Interview',
  'Two entries: 0:00 — Intro2:25 — Main',
].join('\n');

/** 1:05:00: "70:00" in the plain notes is past the end, so it stays text. */
export const WELL_FORMED_DURATION_MS = 3_900_000;

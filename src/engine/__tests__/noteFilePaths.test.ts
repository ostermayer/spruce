import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildNoteFilename,
  EpisodeNote,
  resolveUniqueNoteFilename,
} from '../notes/notesModel';
import {
  folderForNewNote,
  MAX_SHOW_FOLDER_CHARS,
  noteFileName,
  planNoteFileMoves,
  relativeNotePath,
  showFolderName,
  splitNotePath,
  UNKNOWN_SHOW_FOLDER,
} from '../notes/noteFilePaths';

function makeNote(overrides: Partial<EpisodeNote> = {}): EpisodeNote {
  const episodeKey = overrides.episodeKey ?? 'ep_1';
  return {
    id: overrides.id ?? `note_${episodeKey}`,
    episodeKey,
    podcastTitle: 'Daily Tech',
    feedUrl: 'https://feeds.example.com/daily.xml',
    episodeGuid: `guid_${episodeKey}`,
    mediaUrl: `https://cdn.example.com/${episodeKey}.mp3`,
    episodeTitle: 'Episode One',
    publishedAt: Date.UTC(2026, 11, 6),
    listenedAt: Date.UTC(2026, 11, 7),
    durationSec: 1800,
    status: 'ready',
    summary: '',
    highlights: [],
    booksAndTools: [],
    peopleAndOrgs: [],
    links: [],
    figuresAndQuotes: [],
    tags: [],
    transcript: [],
    notesMarkdown: '',
    createdAt: Date.UTC(2026, 11, 7),
    updatedAt: Date.UTC(2026, 11, 7),
    ...overrides,
  };
}

describe('noteFilePaths', () => {
  it('showFolderName strips path characters and never returns . or ..', () => {
    assert.equal(showFolderName('a/b'), 'a b');
    assert.equal(showFolderName('..'), UNKNOWN_SHOW_FOLDER);
    assert.equal(showFolderName('...'), UNKNOWN_SHOW_FOLDER);
    assert.equal(showFolderName('  .hidden.  '), 'hidden');
    assert.equal(showFolderName('<>'), UNKNOWN_SHOW_FOLDER);
    assert.equal(showFolderName(''), UNKNOWN_SHOW_FOLDER);
    assert.equal(showFolderName(undefined), UNKNOWN_SHOW_FOLDER);
    assert.equal(showFolderName('🎙️ Show'), '🎙️ Show');

    const longTitle = 'A'.repeat(300);
    const cleaned = showFolderName(longTitle);
    assert.equal(cleaned.length, MAX_SHOW_FOLDER_CHARS);
    assert.equal(cleaned.includes('/'), false);
    assert.equal(cleaned.includes('..'), false);

    // Windows reserved names and UTF-8 multi-byte APFS 255-byte safety
    assert.equal(showFolderName('AUX'), 'AUX_');
    assert.equal(showFolderName('con'), 'con_');
    const emojiTitle = '🎙️'.repeat(100);
    assert.ok(Buffer.byteLength(showFolderName(emojiTitle), 'utf8') <= 200);
  });

  it('noteFileName uses the publish date and cleaned episode title', () => {
    const file = noteFileName({
      publishedAt: Date.UTC(2026, 11, 6),
      episodeTitle: 'US Sheds 6K Jobs: What/Next?',
    });
    assert.equal(file, '2026-12-06 US Sheds 6K Jobs What Next.md');

    const longEp = noteFileName({
      publishedAt: Date.UTC(2026, 11, 6),
      episodeTitle: 'X'.repeat(180),
    });
    assert.equal(longEp, `2026-12-06 ${'X'.repeat(100)}.md`);
  });

  it('splitNotePath reads legacy and foldered names', () => {
    assert.deepEqual(splitNotePath('2026-12-06 - Show - Ep.md'), {
      file: '2026-12-06 - Show - Ep.md',
    });
    assert.deepEqual(splitNotePath(relativeNotePath('TBPN', '2026-12-06 Ep.md')), {
      folder: 'TBPN',
      file: '2026-12-06 Ep.md',
    });
    // Path traversal segments must never return a parent folder escape
    assert.equal(splitNotePath('../../../etc/passwd.md').folder, undefined);
    assert.equal(splitNotePath('../escape.md').folder, undefined);
    assert.equal(splitNotePath('a/b/c.md').folder, undefined);
  });

  it('splitNotePath round-trips max-length legacy 1.0.0 flat filenames and collision suffixes', () => {
    const legacyNote = makeNote({
      episodeKey: 'abcdef1234567890abcdef1234567890',
      podcastTitle: 'P'.repeat(40),
      episodeTitle: 'E'.repeat(68),
      publishedAt: Date.UTC(2025, 4, 14),
    });
    const maxLegacy = buildNoteFilename(legacyNote);
    assert.equal(maxLegacy.length, 127);
    assert.deepEqual(splitNotePath(maxLegacy), { file: maxLegacy });

    const collided = resolveUniqueNoteFilename(maxLegacy, legacyNote.episodeKey, 'other note content');
    assert.equal(collided.length, 136);
    assert.ok(collided.endsWith(' (abcdef).md'));
    assert.deepEqual(splitNotePath(collided), { file: collided });

    // Multi-byte UTF-8 legacy flat name between 180 and 255 bytes must not be truncated
    const utf8Legacy = `2025-05-14 - ${'é'.repeat(95)}.md`;
    const byteLen = Buffer.byteLength(utf8Legacy, 'utf8');
    assert.ok(byteLen > 180 && byteLen <= 255);
    assert.deepEqual(splitNotePath(utf8Legacy), { file: utf8Legacy });

    // CJK legacy 1.0.0 flat filename (>255 UTF-8 bytes, <=255 APFS chars) and dot-prefixed show names stay verbatim
    const cjkLegacy = buildNoteFilename(
      makeNote({
        podcastTitle: '日'.repeat(40),
        episodeTitle: '本'.repeat(68),
        publishedAt: Date.UTC(2025, 4, 14),
      })
    );
    assert.ok(Buffer.byteLength(cjkLegacy, 'utf8') > 255);
    assert.deepEqual(splitNotePath(cjkLegacy), { file: cjkLegacy });

    const dotPrefixedLegacy = buildNoteFilename(
      makeNote({
        podcastTitle: '.NET Rocks!',
        episodeTitle: 'Modern C#',
        publishedAt: 0,
      })
    );
    assert.ok(dotPrefixedLegacy.startsWith('.NET Rocks!'));
    assert.deepEqual(splitNotePath(dotPrefixedLegacy), { file: dotPrefixedLegacy });

    // Traversal and backslash-escaped single segments are still sanitized
    assert.deepEqual(splitNotePath('..'), { file: 'note.md' });
    assert.deepEqual(splitNotePath('.'), { file: 'note.md' });
    assert.equal(splitNotePath('..\\evil.md').file.includes('\\'), false);
  });

  it('folderForNewNote joins the folder of the same feed even after a title change', () => {
    const existing = makeNote({
      episodeKey: 'ep_old',
      feedUrl: 'http://feeds.example.com/daily.xml',
      podcastTitle: 'Daily Tech',
      localMdFilename: 'Daily Tech/2026-12-01 Old.md',
    });
    const renamed = makeNote({
      episodeKey: 'ep_new',
      feedUrl: 'https://feeds.example.com/daily.xml/',
      podcastTitle: 'Daily Tech Rebranded',
    });

    assert.equal(folderForNewNote(renamed, [existing]), 'Daily Tech');
  });

  it('folderForNewNote suffixes a different feed with the same title', () => {
    const feedA = makeNote({
      episodeKey: 'ep_a',
      feedUrl: 'https://a.example.com/rss',
      podcastTitle: 'Daily',
      localMdFilename: 'Daily/2026-12-01 First.md',
    });
    const feedB = makeNote({
      episodeKey: 'ep_b',
      feedUrl: 'https://b.example.com/rss',
      podcastTitle: 'Daily',
    });

    assert.equal(folderForNewNote(feedB, [feedA]), 'Daily (2)');
  });

  it('planNoteFileMoves moves only legacy files and is empty on a second run', () => {
    const legacy = makeNote({
      episodeKey: 'ep_legacy',
      podcastTitle: 'TBPN',
      episodeTitle: 'Jobs Report',
      localMdFilename: '2026-12-06 - TBPN - Jobs Report.md',
    });
    const alreadyFoldered = makeNote({
      episodeKey: 'ep_new',
      podcastTitle: 'TBPN',
      episodeTitle: 'Already Moved',
      localMdFilename: 'TBPN/2026-12-05 Already Moved.md',
    });

    const firstRun = planNoteFileMoves([legacy, alreadyFoldered]);
    assert.deepEqual(firstRun, [
      {
        episodeKey: 'ep_legacy',
        from: '2026-12-06 - TBPN - Jobs Report.md',
        to: 'TBPN/2026-12-06 Jobs Report.md',
      },
    ]);

    const afterMove = [
      { ...legacy, localMdFilename: firstRun[0].to },
      alreadyFoldered,
    ];
    assert.deepEqual(planNoteFileMoves(afterMove), []);
  });

  it('planNoteFileMoves gives distinct targets to two notes with the same date and title', () => {
    const n1 = makeNote({
      episodeKey: 'ep_1',
      podcastTitle: 'All-In',
      episodeTitle: 'Special Edition',
      localMdFilename: '2026-12-06 - All-In - Special Edition.md',
    });
    const n2 = makeNote({
      episodeKey: 'ep_2',
      podcastTitle: 'All-In',
      episodeTitle: 'Special Edition',
      localMdFilename: '2026-12-06 - All-In - Special Edition (ep_2).md',
    });

    const moves = planNoteFileMoves([n1, n2]);
    assert.equal(moves.length, 2);
    assert.equal(moves[0].to, 'All-In/2026-12-06 Special Edition.md');
    assert.equal(moves[1].to, 'All-In/2026-12-06 Special Edition (2).md');
  });

  it('a half-applied plan resumes without duplicates', () => {
    const notes = [1, 2, 3, 4].map((i) =>
      makeNote({
        episodeKey: `ep_${i}`,
        podcastTitle: i <= 2 ? 'Show One' : 'Show Two',
        feedUrl: i <= 2 ? 'https://one.example.com/rss' : 'https://two.example.com/rss',
        episodeTitle: `Episode ${i}`,
        localMdFilename: `2026-12-06 - Show - Episode ${i}.md`,
      })
    );

    const fullPlan = planNoteFileMoves(notes);
    assert.equal(fullPlan.length, 4);

    // Apply only the first two moves (simulating crash halfway through migration).
    const halfApplied = notes.map((n, idx) =>
      idx < 2 ? { ...n, localMdFilename: fullPlan[idx].to } : n
    );
    const remaining = planNoteFileMoves(halfApplied);
    assert.deepEqual(remaining, fullPlan.slice(2));
  });
});

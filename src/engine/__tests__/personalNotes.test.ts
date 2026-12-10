import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_PODCAST_SETTINGS, Podcast } from '../../models/types';
import { EpisodeNote, PersonalNote } from '../notes/notesModel';
import { resolveExportMarkdown } from '../notes/noteSharing';
import { buildNotesLibrary, searchLibraryDocuments } from '../notes/notesLibrary';
import {
  hasUnsupportedRichMarkdown,
  normalizeMarkdownForRoundTrip,
  personalNoteSearchText,
  renderPersonalOnlyMarkdown,
  searchPersonalNotes,
  withPersonalSection,
} from '../notes/personalNotes';

function makePersonal(overrides: Partial<PersonalNote> = {}): PersonalNote {
  return {
    episodeKey: 'ep_personal_1',
    markdown: 'Key personal takeaway\n\n- Follow up on book',
    podcastTitle: 'Founders',
    episodeTitle: 'Henry Ford',
    feedUrl: 'https://feeds.example.com/founders.xml',
    artworkUrl: 'https://cdn.example.com/founders.jpg',
    publishedAt: Date.UTC(2026, 11, 8),
    createdAt: Date.UTC(2026, 11, 9),
    updatedAt: Date.UTC(2026, 11, 10),
    ...overrides,
  };
}

function makeNote(overrides: Partial<EpisodeNote> = {}): EpisodeNote {
  return {
    id: 'ep_personal_1',
    episodeKey: 'ep_personal_1',
    podcastTitle: 'Founders',
    episodeTitle: 'Henry Ford',
    feedUrl: 'https://feeds.example.com/founders.xml',
    episodeGuid: 'guid-1',
    mediaUrl: 'https://cdn.example.com/ep1.mp3',
    publishedAt: Date.UTC(2026, 11, 8),
    listenedAt: Date.UTC(2026, 11, 9),
    durationSec: 3600,
    status: 'ready',
    summary: 'Spruce summary text.',
    highlights: [],
    booksAndTools: [],
    peopleAndOrgs: [],
    links: [],
    figuresAndQuotes: [],
    tags: [],
    transcript: [],
    notesMarkdown: '',
    createdAt: Date.UTC(2026, 11, 9),
    updatedAt: Date.UTC(2026, 11, 9),
    ...overrides,
  };
}

function makePodcast(overrides: Partial<Podcast> = {}): Podcast {
  return {
    id: 'pod_founders',
    feedUrl: 'https://feeds.example.com/founders.xml',
    title: 'Founders',
    author: 'David Senra',
    description: '',
    artworkUrl: 'https://cdn.example.com/founders-sub.jpg',
    categories: [],
    explicit: false,
    subscribedAt: 1_700_000_000_000,
    lastRefreshedAt: 1_700_000_000_000,
    settings: { ...DEFAULT_PODCAST_SETTINGS },
    ...overrides,
  };
}

describe('personalNotes', () => {
  it('export puts My Notes first before Spruce sections', () => {
    const note = makeNote();
    const personal = makePersonal();
    const md = resolveExportMarkdown(note, undefined, personal);

    const myIdx = md.indexOf('## My Notes');
    const tldrIdx = md.indexOf('## TL;DR');
    assert.ok(myIdx > 0, 'My Notes heading present');
    assert.ok(tldrIdx > myIdx, 'My Notes appears before TL;DR');
    assert.ok(md.includes('Key personal takeaway'));
  });

  it('export without personal text is unchanged', () => {
    const base = '## TL;DR\n\nSummary here.\n';
    assert.equal(withPersonalSection(base, undefined), base);
    assert.equal(withPersonalSection(base, { markdown: '   \n  ' }), base);

    const note = makeNote();
    assert.equal(resolveExportMarkdown(note, undefined, null), resolveExportMarkdown(note));
  });

  it('a personal-only episode appears as a document in its show folder', () => {
    const sub = makePodcast();
    const personal = makePersonal({ episodeKey: 'ep_only_mine' });

    const shows = buildNotesLibrary([], [sub], [personal]);
    assert.equal(shows.length, 1);
    assert.equal(shows[0].key, 'show:pod_founders');
    assert.equal(shows[0].noteCount, 1);
    assert.equal(shows[0].documents.length, 1);
    assert.equal(shows[0].documents[0].note, undefined);
    assert.equal(shows[0].documents[0].personal?.episodeKey, 'ep_only_mine');
  });

  it('search finds a word at the end of a 50,000-character personal note', () => {
    const filler = 'podcast listening thoughts '.repeat(2000); // > 50,000 chars
    assert.ok(filler.length > 50_000);
    const longPersonal = makePersonal({
      episodeKey: 'ep_long',
      markdown: `${filler}\n\nFinal takeaway: hyperionquantumflux`,
    });

    assert.ok(personalNoteSearchText(longPersonal).includes('hyperionquantumflux'));
    const directHits = searchPersonalNotes([longPersonal], 'hyperionquantumflux');
    assert.deepEqual(
      directHits.map((p) => p.episodeKey),
      ['ep_long']
    );

    const shows = buildNotesLibrary([], [], [longPersonal]);
    const libHits = searchLibraryDocuments(shows, 'hyperionquantumflux');
    assert.deepEqual(
      libHits.map((d) => d.episodeKey),
      ['ep_long']
    );
  });

  it('a private personal note exports without feed or audio URLs', () => {
    const privatePersonal = makePersonal({
      feedUrl: 'https://members.example.com/rss/42?token=SECRET123',
      markdown: 'Private show thought',
    });
    const standalone = renderPersonalOnlyMarkdown(privatePersonal);
    assert.equal(standalone.includes('SECRET123'), false);
    assert.equal(standalone.includes('feed_url:'), false);
    assert.ok(standalone.includes('## My Notes'));
    assert.ok(standalone.includes('Private show thought'));

    // Persisted isPrivateFeed keeps feed_url redacted even after unsubscribing from a Basic-Auth show
    const unsubPrivateAuth = makePersonal({
      feedUrl: 'https://members.example.com/feed.xml',
      isPrivateFeed: true,
      markdown: 'Auth show thought',
    });
    assert.equal(renderPersonalOnlyMarkdown(unsubPrivateAuth).includes('feed_url:'), false);

    // Frontmatter containing a multiline `\n## ` string must never be split by withPersonalSection
    const trickyFm = '---\ntitle: "Line 1\n## Not a heading"\n---\n\n# Ep\n\n## TL;DR\n\nBody.\n';
    const withTricky = withPersonalSection(trickyFm, { markdown: 'My note' });
    assert.ok(withTricky.startsWith('---\ntitle: "Line 1\n## Not a heading"\n---\n\n# Ep\n\n## My Notes'));

    const privateSpruce = makeNote({
      feedUrl: 'https://members.example.com/rss/42?token=SECRET123',
      mediaUrl: 'https://cdn.example.com/ep1.mp3?sig=SECRET456',
      isPrivateFeed: true,
    });
    const merged = resolveExportMarkdown(privateSpruce, undefined, privatePersonal);
    assert.equal(merged.includes('SECRET123'), false);
    assert.equal(merged.includes('SECRET456'), false);
    assert.ok(merged.includes('## My Notes'));
  });

  it('flags unsupported Markdown structures before switching to Rich Text', () => {
    assert.equal(hasUnsupportedRichMarkdown('## Heading\n\n**Bold** and *italic*\n\n- item 1\n- item 2'), false);
    assert.equal(hasUnsupportedRichMarkdown('[Spruce](https://spruceapp.fm) and <https://spruceapp.fm>'), false);
    assert.equal(hasUnsupportedRichMarkdown('| Col A | Col B |\n| --- | --- |\n| 1 | 2 |'), true);
    assert.equal(hasUnsupportedRichMarkdown('Claim[^1]\n\n[^1]: Source'), true);
    assert.equal(hasUnsupportedRichMarkdown('![diagram](https://example.com/a.png)'), true);
    assert.equal(hasUnsupportedRichMarkdown('[Spruce][1]\n\n[1]: https://spruceapp.fm'), true);
    assert.equal(hasUnsupportedRichMarkdown('<details><summary>More</summary></details>'), true);
    assert.equal(hasUnsupportedRichMarkdown('- [x] Done task'), true);
    assert.equal(normalizeMarkdownForRoundTrip('a  \r\n\r\n\r\nb  '), 'a\n\nb');
  });
});

import { restoredEpisodeId } from '../notes/archiveRestore';
import { queueNoteKeys } from '../notes/captureKeys';
import { withNotePrivacy } from '../notes/notePrivacy';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  createDocument,
  Extension,
  flattenExtensions,
  getSchema,
  sortExtensions,
} from '@tiptap/core';
import { StarterKit } from '@tiptap/starter-kit';
import { Markdown, MarkdownManager } from '@tiptap/markdown';
import { DEFAULT_PODCAST_SETTINGS, Podcast } from '../../models/types';
import { EpisodeNote, isPrivateNoteSource, PersonalNote, sha256Hex } from '../notes/notesModel';
import { resolveExportMarkdown } from '../notes/noteSharing';
import { detailMiniPlayerPlacement } from '../navigation/miniPlayerPlacement';
import { buildNotesLibrary, searchLibraryDocuments } from '../notes/notesLibrary';
import {
  hasUnsupportedRichMarkdown,
  isSafeNoteLinkUri,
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

  it('protects an older personal note from Download Back under a public show', () => {
    const episodeKey = 'c'.repeat(64);
    const personal = makePersonal({ episodeKey, episodeId: restoredEpisodeId(episodeKey) });
    const standalone = renderPersonalOnlyMarkdown(personal);
    assert.ok(!standalone.includes(episodeKey));
    assert.ok(!standalone.includes(personal.feedUrl!));
    const combined = resolveExportMarkdown(makeNote({ episodeKey }), undefined, personal);
    assert.ok(!combined.includes(episodeKey));
  });

  it('uses the same private Markdown key for standalone personal notes, including saved logins', () => {
    const episodeKey = 'd'.repeat(64);
    const expected = 'private-v1:' + sha256Hex('pine-note-export-v1|' + episodeKey);
    for (const text of [
      renderPersonalOnlyMarkdown(makePersonal({ episodeKey, isPrivateFeed: true })),
      renderPersonalOnlyMarkdown(makePersonal({ episodeKey }), { isPrivate: true }),
      renderPersonalOnlyMarkdown(makePersonal({ episodeKey, feedUrl: 'https://example.org/show?token=test' })),
    ]) {
      assert.ok(text.includes('episode_key: "' + expected + '"'));
      assert.ok(!text.includes(episodeKey));
    }
    assert.ok(renderPersonalOnlyMarkdown(makePersonal({ episodeKey })).includes('episode_key: "' + episodeKey + '"'));
  });

  it('protects a personal Markdown key from an Archive stream without a feed', () => {
    const episodeKey = 'e'.repeat(64);
    const archived = makePersonal({ episodeKey, episodeId: 'archive:' + episodeKey, feedUrl: undefined });
    assert.ok(!renderPersonalOnlyMarkdown(archived).includes(episodeKey));
  });

  it('honors a personal note marked private when combined with an older episode note', () => {
    const episodeKey = 'c'.repeat(64);
    const note = makeNote({ episodeKey, notesMarkdown: 'episode_key: "' + episodeKey + '"' });
    const personal = makePersonal({ episodeKey, isPrivateFeed: true });
    const combined = resolveExportMarkdown(note, undefined, personal);
    assert.ok(combined.includes(personal.markdown));
    assert.ok(!combined.includes(episodeKey));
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
    assert.equal(
      hasUnsupportedRichMarkdown('[Wiki](https://en.wikipedia.org/wiki/Podcast_(media)) and <mailto:hi@spruceapp.fm>'),
      false
    );
    assert.equal(hasUnsupportedRichMarkdown('| Col A | Col B |\n| --- | --- |\n| 1 | 2 |'), true);
    assert.equal(hasUnsupportedRichMarkdown('Claim[^1]\n\n[^1]: Source'), true);
    assert.equal(hasUnsupportedRichMarkdown('![diagram](https://example.com/a.png)'), true);
    assert.equal(hasUnsupportedRichMarkdown('[Spruce][1]\n\n[1]: https://spruceapp.fm'), true);
    assert.equal(hasUnsupportedRichMarkdown('<details><summary>More</summary></details>'), true);
    assert.equal(hasUnsupportedRichMarkdown('<u>underlined</u>'), true);
    assert.equal(hasUnsupportedRichMarkdown('- [x] Done task'), true);
    assert.equal(hasUnsupportedRichMarkdown('[Click](javascript:alert(1))'), true);
    assert.equal(hasUnsupportedRichMarkdown('[Click](<javascript:alert(1)>)'), true);
    assert.equal(hasUnsupportedRichMarkdown('[Secret](file:///etc/passwd)'), true);
    assert.equal(hasUnsupportedRichMarkdown('[Data](data:text/html,hello)'), true);
    assert.equal(hasUnsupportedRichMarkdown('[Rel](/etc/passwd)'), true);
    assert.equal(hasUnsupportedRichMarkdown('<javascript:alert(1)>'), true);
    assert.equal(hasUnsupportedRichMarkdown('<file:///etc/passwd>'), true);
    assert.equal(normalizeMarkdownForRoundTrip('a  \r\n\r\n\r\nb  '), 'a\n\nb');
  });

  it('validates safe link URIs strictly for My Notes', () => {
    for (const safe of [
      'https://spruceapp.fm',
      'http://example.com/path?a=1#frag',
      'https://en.wikipedia.org/wiki/Podcast_(media)',
      'HTTPS://SPRUCEAPP.FM/notes',
      'mailto:hello@spruceapp.fm',
    ]) {
      assert.equal(isSafeNoteLinkUri(safe), true, `expected safe URI: ${safe}`);
    }

    for (const unsafe of [
      '',
      '   ',
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'java\tscript:alert(1)',
      'java\nscript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'blob:https://example.com/abc',
      '//evil.com/phish',
      '/etc/passwd',
      '../secret.db',
      'https://',
      'https:///etc/passwd',
      'mailto:',
    ]) {
      assert.equal(isSafeNoteLinkUri(unsafe), false, `expected rejected URI: ${JSON.stringify(unsafe)}`);
    }
  });

  it('configures TipTap v3 StarterKit without Underline, with a single openOnClick:false Link, and strips unsafe Markdown links', () => {
    const SafeMarkdownLink = Extension.create({
      name: 'safeMarkdownLink',
      priority: 1001,
      markdownTokenName: 'link',
      parseMarkdown(token, helpers) {
        const href = typeof token.href === 'string' ? token.href : '';
        const inline = helpers.parseInline(token.tokens || []);
        if (!isSafeNoteLinkUri(href)) {
          return inline;
        }
        return helpers.applyMark('link', inline, {
          href,
          title: token.title || null,
        });
      },
    });

    const extensions = [
      StarterKit.configure({
        underline: false,
        link: {
          openOnClick: false,
          autolink: true,
          defaultProtocol: 'https',
          HTMLAttributes: {
            target: null,
            rel: 'noopener noreferrer nofollow',
            class: null,
          },
          isAllowedUri: (url) => isSafeNoteLinkUri(url),
          shouldAutoLink: (url) => isSafeNoteLinkUri(url),
        },
      }),
      SafeMarkdownLink,
      Markdown,
    ];

    const flattened = sortExtensions(flattenExtensions(extensions));
    const underlineExtensions = flattened.filter((ext) => ext.name === 'underline');
    const linkExtensions = flattened.filter((ext) => ext.name === 'link');

    assert.equal(underlineExtensions.length, 0, 'StarterKit must disable underline');
    assert.equal(linkExtensions.length, 1, 'Link extension must be registered exactly once');
    assert.equal(linkExtensions[0].options.openOnClick, false, 'Link must have openOnClick: false');
    assert.equal(linkExtensions[0].options.autolink, true, 'Link must keep autolink: true');
    assert.equal(
      linkExtensions[0].options.isAllowedUri('javascript:alert(1)', {
        defaultValidate: () => true,
        protocols: [],
        defaultProtocol: 'https',
      }),
      false
    );
    assert.equal(
      linkExtensions[0].options.isAllowedUri('file:///etc/passwd', {
        defaultValidate: () => true,
        protocols: [],
        defaultProtocol: 'https',
      }),
      false
    );
    assert.equal(
      linkExtensions[0].options.isAllowedUri('https://spruceapp.fm', {
        defaultValidate: () => true,
        protocols: [],
        defaultProtocol: 'https',
      }),
      true
    );

    const schema = getSchema(extensions);
    assert.equal(schema.marks.underline, undefined, 'Schema must not include underline mark');
    assert.ok(schema.marks.link, 'Schema must include link mark');

    // Empty-doc hydration payload remains schema-valid and serializes to empty markdown
    const emptyDoc = createDocument({ type: 'doc', content: [{ type: 'paragraph' }] }, schema);
    emptyDoc.check();

    const manager = new MarkdownManager({ extensions });
    assert.equal(manager.serialize(emptyDoc.toJSON()), '');

    // Safe Markdown links round-trip cleanly
    const safeDoc = manager.parse('Check [Spruce](https://spruceapp.fm) and **bold** *italic*');
    const safeSerialized = manager.serialize(safeDoc);
    assert.equal(safeSerialized, 'Check [Spruce](https://spruceapp.fm) and **bold** *italic*');
    assert.equal(hasUnsupportedRichMarkdown(safeSerialized), false);

    // Unsafe Markdown link schemes never create a link mark
    for (const unsafeMd of [
      '[Evil](javascript:alert(1))',
      '[Leak](file:///etc/passwd)',
      '[Data](data:text/html,<b>x</b>)',
      '[Rel](/etc/passwd)',
    ]) {
      const parsed = manager.parse(unsafeMd);
      const serializedJson = JSON.stringify(parsed);
      assert.equal(
        serializedJson.includes('"type":"link"'),
        false,
        `expected no link mark for ${unsafeMd}, got ${serializedJson}`
      );
    }
  });

  it('enforces RichNotesEditor, modal edit screen, and detail mini player safety contracts', () => {
    const repoRoot = path.resolve(__dirname, '..', '..', '..');
    const richEditorSrc = fs.readFileSync(
      path.join(repoRoot, 'src/components/notes/RichNotesEditor.tsx'),
      'utf8'
    );
    const editScreenSrc = fs.readFileSync(
      path.join(repoRoot, 'src/app/note/[id]/edit.tsx'),
      'utf8'
    );
    const rootLayoutSrc = fs.readFileSync(path.join(repoRoot, 'src/app/_layout.tsx'), 'utf8');

    // RichNotesEditor: single Link via StarterKit, no Underline, safe links, anti-zoom, hydration, flush
    assert.equal(richEditorSrc.includes('@tiptap/extension-link'), false);
    assert.ok(richEditorSrc.includes('underline: false'));
    assert.ok(richEditorSrc.includes('openOnClick: false'));
    assert.ok(richEditorSrc.includes('isAllowedUri:'));
    assert.ok(richEditorSrc.includes('handleDOMEvents'));
    assert.ok(richEditorSrc.includes('-webkit-touch-callout: none'));
    assert.ok(richEditorSrc.includes('Math.max(16,'));
    assert.ok(richEditorSrc.includes('fontSize: 16'));
    assert.ok(richEditorSrc.includes('shouldRerenderOnTransaction: false'));
    assert.ok(richEditorSrc.includes('useEditorState'));
    assert.ok(richEditorSrc.includes('getLatestMarkdown'));
    assert.ok(richEditorSrc.includes('emitUpdate: false'));
    assert.ok(richEditorSrc.includes('useDOMImperativeHandle'));

    // edit.tsx: mount-stable initialMarkdown, WKWebView scroll locked, reload getter, settle before unmount
    assert.equal(editScreenSrc.includes('initialMarkdown={draft}'), false);
    assert.ok(editScreenSrc.includes('scrollEnabled: false'));
    assert.ok(editScreenSrc.includes('bounces: false'));
    assert.ok(editScreenSrc.includes('getLatestMarkdown={getLatestMarkdown}'));
    assert.ok(editScreenSrc.includes('await settleActiveEditor()'));

    // _layout.tsx: the root Stack's screenLayout decides the bar; the note/[id]/edit modal gets none
    assert.ok(rootLayoutSrc.includes('screenLayout={renderDetailScreenLayout}'));
    assert.equal(detailMiniPlayerPlacement('note/[id]/edit'), 'none');
  });
});

describe('a note recorded public keeps its server key (ADR-047)', () => {
  const feedUrl = 'https://feeds.example.com/xmsftuzjjykcmqwolaqn6mdn';
  const note = {
    episodeKey: 'a'.repeat(64), episodeId: 'e1', podcastId: 'p1', feedUrl, episodeGuid: 'g1',
    mediaUrl: 'https://cdn.example.com/e1.mp3', isPrivateFeed: false,
  };
  const key = (n: typeof note) => queueNoteKeys(n, {}).serverEpisodeKey;
  const personal = makePersonal({ episodeKey: note.episodeKey, episodeId: 'e1', podcastId: 'p1', feedUrl });

  it('a listing that went away hides the address in exports but never re-keys the note', () => {
    for (const [name, checked] of Object.entries({
      'its own subscription': withNotePrivacy(note, null, { podcast: { feedUrl } }),
      'its My Notes': withNotePrivacy(note, personal),
      'My Notes saved after the listing went': withNotePrivacy(note, { ...personal, isPrivateFeed: true }),
      'a save over the stored row': withNotePrivacy({ ...note, isPrivateFeed: undefined as unknown as boolean }, personal, undefined, note),
    })) {
      assert.equal(key({ ...note, isPrivateFeed: checked.isPrivateFeed }), key(note), name);
      assert.notEqual(checked.isPrivateFeed, true, name);
      assert.equal(isPrivateNoteSource(checked as unknown as EpisodeNote), true, name);
    }
  });

  it('a signed audio link the note once had never re-keys it at a later save', () => {
    const plain = { ...note, feedUrl: 'https://feeds.example.com/show.xml' };
    const signed = { ...plain, mediaUrl: 'https://cdn.example.com/e1.mp3?token=0123456789abcdef0123456789abcdef' };
    const saved = withNotePrivacy(plain, null, undefined, signed);
    assert.equal(isPrivateNoteSource(saved as unknown as EpisodeNote), true);
    for (const again of [withNotePrivacy(saved), withNotePrivacy(plain, null, undefined, saved)]) {
      assert.equal(again.isPrivateFeed, false);
      assert.equal(isPrivateNoteSource(again as unknown as EpisodeNote), true);
    }
  });

  it('My Notes written on an Archive copy hides the public note in exports but never re-keys it', () => {
    const plain = { ...note, feedUrl: 'https://feeds.example.com/show.xml' };
    const onCopy = { ...personal, feedUrl: plain.feedUrl, episodeId: restoredEpisodeId(note.episodeKey), isPrivateFeed: true };
    const saved = withNotePrivacy(plain, onCopy, { podcast: { feedUrl: plain.feedUrl } });
    assert.equal(saved.isPrivateFeed, false);
    assert.equal(isPrivateNoteSource(saved as unknown as EpisodeNote), true);
    const withLogin = { podcast: { feedUrl: plain.feedUrl, settings: { username: 'me' } } };
    assert.equal(withNotePrivacy(plain, onCopy, withLogin).isPrivateFeed, true);
  });

  it('a login, a private address or an Archive copy still turns the record private', () => {
    const own = { podcast: { feedUrl, settings: { username: 'me' } } };
    assert.equal(withNotePrivacy(note, null, own).isPrivateFeed, true);
    assert.equal(withNotePrivacy(note, null, { podcast: { feedUrl, isImportedMedia: true } }).isPrivateFeed, true);
    assert.equal(withNotePrivacy({ ...note, episodeId: restoredEpisodeId(note.episodeKey) }).isPrivateFeed, true);
    const plain = { ...note, feedUrl: 'https://feeds.example.com/show.xml' };
    assert.equal(withNotePrivacy(plain, { ...personal, feedUrl: plain.feedUrl, isPrivateFeed: true }).isPrivateFeed, true);
  });
});

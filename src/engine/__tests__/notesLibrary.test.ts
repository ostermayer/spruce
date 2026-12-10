import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { DEFAULT_PODCAST_SETTINGS, Podcast } from '../../models/types';
import { ArchivedEpisodeItem, EpisodeNote } from '../notes/notesModel';
import { groupArchiveShows, UNKNOWN_SHOW_TITLE } from '../notes/archiveShows';
import {
  buildNotesLibrary,
  decodeShowRouteParam,
  encodeShowRouteParam,
  noteActivityAt,
  searchNotesLibrary,
} from '../notes/notesLibrary';

function makePodcast(overrides: Partial<Podcast> = {}): Podcast {
  return {
    id: 'pod_1',
    feedUrl: 'https://feeds.example.com/allin.xml',
    title: 'All-In Podcast',
    author: 'Besties',
    description: '',
    artworkUrl: 'https://cdn.example.com/allin-sub.jpg',
    categories: [],
    explicit: false,
    subscribedAt: 1_700_000_000_000,
    lastRefreshedAt: 1_700_000_000_000,
    settings: { ...DEFAULT_PODCAST_SETTINGS },
    ...overrides,
  };
}

function makeNote(overrides: Partial<EpisodeNote> = {}): EpisodeNote {
  const episodeKey = overrides.episodeKey ?? 'ep_1';
  return {
    id: overrides.id ?? `note_${episodeKey}`,
    episodeKey,
    podcastTitle: 'All-In',
    feedUrl: 'https://feeds.example.com/allin.xml',
    episodeGuid: `guid_${episodeKey}`,
    mediaUrl: `https://cdn.example.com/${episodeKey}.mp3`,
    artworkUrl: 'https://cdn.example.com/allin-note.jpg',
    episodeTitle: 'Episode 1',
    publishedAt: Date.UTC(2025, 5, 1),
    listenedAt: 0,
    durationSec: 3600,
    status: 'ready',
    summary: 'Summary text',
    highlights: [],
    booksAndTools: [],
    peopleAndOrgs: [],
    links: [],
    figuresAndQuotes: [],
    tags: [],
    transcript: [],
    notesMarkdown: '',
    createdAt: Date.UTC(2025, 5, 2),
    updatedAt: Date.UTC(2025, 5, 2),
    ...overrides,
  };
}

describe('notesLibrary', () => {
  it('groups two notes of one subscribed feed under show:<id> across http and https', () => {
    const sub = makePodcast({
      id: 'pod_allin',
      feedUrl: 'https://feeds.example.com/allin.xml',
      title: 'All-In Subscribed',
    });
    const n1 = makeNote({
      episodeKey: 'ep_1',
      feedUrl: 'http://feeds.example.com/allin.xml',
    });
    const n2 = makeNote({
      episodeKey: 'ep_2',
      feedUrl: 'https://feeds.example.com/allin.xml/',
    });

    const shows = buildNotesLibrary([n1, n2], [sub]);
    assert.equal(shows.length, 1);
    assert.equal(shows[0].key, 'show:pod_allin');
    assert.equal(shows[0].podcastId, 'pod_allin');
    assert.equal(shows[0].noteCount, 2);
  });

  it('keeps an unsubscribed show notes together by feed', () => {
    const n1 = makeNote({
      episodeKey: 'ep_a',
      podcastTitle: 'Old Show',
      feedUrl: 'https://unsub.example.com/feed.xml',
    });
    const n2 = makeNote({
      episodeKey: 'ep_b',
      podcastTitle: 'Old Show Renamed',
      feedUrl: 'http://unsub.example.com/feed.xml/',
    });

    const shows = buildNotesLibrary([n1, n2], []);
    assert.equal(shows.length, 1);
    assert.ok(shows[0].key.startsWith('feed:'));
    assert.equal(shows[0].podcastId, undefined);
    assert.equal(shows[0].noteCount, 2);
  });

  it('falls back to title, then to Unknown show', () => {
    const titled = makeNote({
      episodeKey: 'ep_t',
      feedUrl: '',
      podcastTitle: 'Imported Talks',
    });
    const unknown = makeNote({
      episodeKey: 'ep_u',
      feedUrl: '',
      podcastTitle: '   ',
    });

    const shows = buildNotesLibrary([titled, unknown], []);
    assert.equal(shows.length, 2);
    const byKey = new Map(shows.map((s) => [s.key, s]));
    assert.equal(byKey.get('unknown')?.title, UNKNOWN_SHOW_TITLE);
    assert.equal(byKey.get('unknown')?.noteCount, 1);
    const titleShow = shows.find((s) => s.key.startsWith('title:'));
    assert.equal(titleShow?.title, 'Imported Talks');
  });

  it('uses subscription title and artwork over note values', () => {
    const sub = makePodcast({
      id: 'pod_1',
      title: 'Canonical Title',
      artworkUrl: 'https://cdn.example.com/canonical.jpg',
    });
    const note = makeNote({
      podcastTitle: 'Stale Note Title',
      artworkUrl: 'https://cdn.example.com/stale.jpg',
    });

    const shows = buildNotesLibrary([note], [sub]);
    assert.equal(shows[0].title, 'Canonical Title');
    assert.equal(shows[0].artworkUrl, 'https://cdn.example.com/canonical.jpg');
  });

  it('orders shows by latest activity and notes by publish date', () => {
    const yesterday = Date.UTC(2026, 11, 9, 12, 0);
    const today = Date.UTC(2026, 11, 10, 12, 0);

    const aOld = makeNote({
      episodeKey: 'a_2024',
      feedUrl: 'https://a.example.com/rss',
      podcastTitle: 'Show A',
      publishedAt: Date.UTC(2024, 5, 1),
      listenedAt: yesterday,
      createdAt: yesterday - 1000,
    });
    const aNew = makeNote({
      episodeKey: 'a_2025',
      feedUrl: 'https://a.example.com/rss',
      podcastTitle: 'Show A',
      publishedAt: Date.UTC(2025, 5, 1),
      listenedAt: yesterday - 5000,
      createdAt: yesterday - 6000,
    });
    const bToday = makeNote({
      episodeKey: 'b_1',
      feedUrl: 'https://b.example.com/rss',
      podcastTitle: 'Show B',
      publishedAt: Date.UTC(2023, 1, 1),
      listenedAt: 0,
      createdAt: today,
    });

    assert.equal(noteActivityAt(aOld), yesterday);
    assert.equal(noteActivityAt(bToday), today);

    const shows = buildNotesLibrary([aOld, aNew, bToday], []);
    assert.deepEqual(
      shows.map((s) => s.title),
      ['Show B', 'Show A']
    );
    assert.deepEqual(
      shows[1].notes.map((n) => n.episodeKey),
      ['a_2025', 'a_2024']
    );
  });

  it('includes failed, queued, pending_backfill, and processing notes', () => {
    const notes = [
      makeNote({ episodeKey: 'e1', status: 'ready' }),
      makeNote({ episodeKey: 'e2', status: 'processing' }),
      makeNote({ episodeKey: 'e3', status: 'queued' }),
      makeNote({ episodeKey: 'e4', status: 'pending_backfill' }),
      makeNote({ episodeKey: 'e5', status: 'failed' }),
    ];

    const shows = buildNotesLibrary(notes, []);
    assert.equal(shows.length, 1);
    assert.equal(shows[0].noteCount, 5);
  });

  it('searchNotesLibrary matches folded text in titles, summary, and tags', () => {
    const shows = buildNotesLibrary(
      [
        makeNote({
          episodeKey: 'ep_cafe',
          episodeTitle: 'Morning Café Espresso',
          summary: 'Deep dive into roasting',
          tags: ['coffee'],
        }),
        makeNote({
          episodeKey: 'ep_tag',
          episodeTitle: 'Macro Update',
          summary: 'Central banks',
          tags: ['Économie'],
        }),
      ],
      []
    );

    assert.deepEqual(
      searchNotesLibrary(shows, 'cafe').map((n) => n.episodeKey),
      ['ep_cafe']
    );
    assert.deepEqual(
      searchNotesLibrary(shows, 'roasting').map((n) => n.episodeKey),
      ['ep_cafe']
    );
    assert.deepEqual(
      searchNotesLibrary(shows, 'economie').map((n) => n.episodeKey),
      ['ep_tag']
    );
    assert.deepEqual(searchNotesLibrary(shows, '   '), []);
  });

  it('builds 1,000 notes in under 50 ms', () => {
    const podcasts = Array.from({ length: 40 }, (_, i) =>
      makePodcast({
        id: `pod_${i}`,
        title: `Show ${i}`,
        feedUrl: `https://feeds.example.com/show-${i}.xml`,
      })
    );
    const notes = Array.from({ length: 1000 }, (_, i) => {
      const p = i % 50;
      return makeNote({
        episodeKey: `ep_${i}`,
        feedUrl: `https://feeds.example.com/show-${p}.xml`,
        podcastTitle: `Show ${p}`,
        episodeTitle: `Episode ${i}`,
        publishedAt: 1_700_000_000_000 + i * 1000,
        createdAt: 1_700_000_000_000 + i * 1000,
      });
    });

    const start = performance.now();
    const shows = buildNotesLibrary(notes, podcasts);
    const elapsedMs = performance.now() - start;

    assert.equal(shows.length, 50);
    assert.ok(elapsedMs < 50, `Expected < 50 ms, took ${elapsedMs.toFixed(1)} ms`);
  });

  it('keeps archive grouping keys and order unchanged', () => {
    const sub = makePodcast({
      id: 'pod_1',
      title: 'Beta Show',
      feedUrl: 'https://beta.example.com/feed.xml',
    });
    const items: ArchivedEpisodeItem[] = [
      {
        episodeKey: 'k1',
        podcastTitle: 'Beta',
        episodeTitle: 'Ep 1',
        feedUrl: 'http://beta.example.com/feed.xml',
        bytes: 1000,
        monthlyCostMicros: 10,
        isShared: false,
        status: 'active',
        archivedAtMs: 200,
      },
      {
        episodeKey: 'k2',
        podcastTitle: 'Alpha Show',
        episodeTitle: 'Ep 2',
        feedUrl: 'https://alpha.example.com/feed.xml',
        bytes: 2000,
        monthlyCostMicros: 20,
        isShared: false,
        status: 'active',
        archivedAtMs: 100,
      },
    ];

    const grouped = groupArchiveShows(items, [sub]);
    assert.deepEqual(
      grouped.map((g) => g.key),
      ['feed:alpha.example.com/feed.xml', 'show:pod_1']
    );
    assert.equal(grouped[1].title, 'Beta Show');
  });

  it('round-trips show route keys containing slashes, percent escapes, and Unicode safely', () => {
    const keys = [
      'show:pod_123',
      'feed:unsub.example.com/a%20b/feed.xml',
      'title:café 🎙️',
      'unknown',
    ];
    for (const key of keys) {
      const encoded = encodeShowRouteParam(key);
      assert.equal(encoded.includes('/'), false);
      assert.equal(encoded.includes('%'), false);
      assert.equal(decodeShowRouteParam(encoded), key);
    }
  });
});

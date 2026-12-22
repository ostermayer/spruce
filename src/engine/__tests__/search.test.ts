import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  appendRelated,
  createContextualSearcher,
  createSearcher,
  foldCharacters,
  MAX_BODY_SEARCH_CHARS,
  normalizeSearchText,
  SearchFields,
  tokenizeQuery,
} from '../search/localSearch';
import {
  canSuperSearchAddMatches,
  fetchSuperSearchTerms,
  parseSuperSearchTerms,
  SUPER_SEARCH_DEBOUNCE_MS,
  SUPER_SEARCH_MAX_QUERY_CHARS,
  SUPER_SEARCH_MAX_TERMS,
  SUPER_SEARCH_PATH,
  SUPER_SEARCH_RATE_LIMIT_PAUSE_MS,
  SUPER_SEARCH_UNAVAILABLE_PAUSE_MS,
  SuperSearchClient,
  SuperSearchOutcome,
  superSearchQuery,
  SuperSearchScheduler,
} from '../search/superSearch';
import type { SchedulerClock } from '../notes/hybridSearchScheduler';
import { Episode, Playlist, Podcast, SmartPlaylistRules } from '../../models/types';
import {
  countPlaylistMatches,
  DEFAULT_SMART_RULES,
  evaluatePlaylist,
} from '../playlists/smartPlaylistEngine';
import { selectTopCaptureEpisodes } from '../notes/capturePickerModel';
import { IdentifiedDirectoryPodcast } from '../discovery/showIdentity';
import {
  ArchivedEpisodeItem,
  EpisodeNote,
  searchNotesLocally,
} from '../notes/notesModel';
import { groupArchiveShows } from '../notes/archiveShows';
import {
  mergeSuperSearchRows,
  offlineDirectoryResults,
  showIdsWithVideo,
  RecentDirectoryRows,
} from '../search/directorySearch';
import { selectLocalNoteHits, superSearchNoteHits } from '../search/superSearchNotes';
import { searchArchiveWithSuperSearch } from '../search/superSearchArchive';

interface Show {
  id: string;
  title: string;
  author?: string;
  description?: string;
}

const showFields = (s: Show): SearchFields => ({
  title: s.title,
  author: s.author,
  body: s.description,
});

function ids(hits: { item: Show }[]): string[] {
  return hits.map((h) => h.item.id);
}

describe('localSearch normalization', () => {
  it('folds case, accents, curly quotes and dashes into plain words', () => {
    assert.equal(normalizeSearchText('Café — Don’t PANIC!'), 'cafe dont panic');
    assert.equal(normalizeSearchText('Straße “Ærø” ﬁle'), 'strasse aero file');
    assert.deepEqual(tokenizeQuery('  the  The THE news '), ['the', 'news']);
  });

  it('splits words at emoji, so a short word glued to one still matches', () => {
    const headphones = '\uD83C\uDFA7';
    assert.equal(normalizeSearchText(`${headphones}AI Weekly`), 'ai weekly');
    const search = createSearcher(showFields);
    assert.deepEqual(ids(search([{ id: 'a', title: `${headphones}AI Weekly` }], 'ai')), ['a']);
  });

  it('keeps punctuation when only folding characters', () => {
    assert.equal(foldCharacters('Don’t—Stop'), "don't-stop");
  });
});

describe('localSearch matching and ranking', () => {
  const shows: Show[] = [
    { id: 'body', title: 'Morning Brief', description: 'Daily history lessons' },
    { id: 'author', title: 'Weekly Show', author: 'History Guild' },
    { id: 'title', title: 'History Hour', author: 'Dan' },
    { id: 'said', title: 'He said, she said' },
  ];
  const search = createSearcher(showFields);

  it('ranks title over author over description and requires every word', () => {
    assert.deepEqual(ids(search(shows, 'history')), ['title', 'author', 'body']);
    assert.deepEqual(ids(search(shows, 'history dan')), ['title']);
    assert.deepEqual(ids(search(shows, 'history nobody')), []);
  });

  it('matches word starts for short words but never inside other words', () => {
    const list: Show[] = [
      { id: 'ai', title: 'AI Weekly' },
      { id: 'aim', title: 'Aim High' },
      { id: 'said', title: 'He said' },
    ];
    assert.deepEqual(ids(search(list, 'ai')), ['ai', 'aim']);
    assert.deepEqual(ids(search(list, 'aid')), ['said']);
  });

  it('finds accented text with a plain query and the other way round', () => {
    const list: Show[] = [{ id: 'cafe', title: 'Café Society' }];
    assert.deepEqual(ids(search(list, 'cafe')), ['cafe']);
    assert.deepEqual(ids(search([{ id: 'x', title: 'Cafe Talk' }], 'CAFÉ')), ['x']);
  });

  it('keeps the caller order when asked', () => {
    assert.deepEqual(ids(search(shows, 'history', { order: 'original' })), [
      'body',
      'author',
      'title',
    ]);
  });

  it('puts related matches after every direct match and flags them', () => {
    const list: Show[] = [
      { id: 'ml', title: 'Machine Learning Today' },
      { id: 'ai', title: 'AI Weekly' },
      { id: 'cooking', title: 'Cooking Hour' },
    ];
    const hits = search(list, 'ai', { extraTerms: ['machine learning', 'AI', 'robots'] });
    assert.deepEqual(
      hits.map((h) => [h.item.id, h.related]),
      [
        ['ai', false],
        ['ml', true],
      ]
    );
  });

  it('applies the limit after tiering', () => {
    assert.deepEqual(ids(search(shows, 'history', { limit: 2 })), ['title', 'author']);
  });

  it('strips markup and ignores text past the description limit', () => {
    const list: Show[] = [
      { id: 'tag', title: 'A', description: '<p>Hello <b>world</b></p>' },
      { id: 'late', title: 'B', description: `${'x '.repeat(MAX_BODY_SEARCH_CHARS)}needle` },
    ];
    assert.deepEqual(ids(search(list, 'hello world')), ['tag']);
    assert.deepEqual(ids(search(list, 'needle')), []);
    assert.deepEqual(ids(search(list, 'p')), []);
  });

  it('returns nothing for an empty or punctuation-only query', () => {
    assert.deepEqual(search(shows, '   '), []);
    assert.deepEqual(search(shows, '?!'), []);
  });

  it('normalizes each item object once across searches', () => {
    let calls = 0;
    const counted = createSearcher((s: Show) => {
      calls += 1;
      return showFields(s);
    });
    counted(shows, 'history');
    counted(shows, 'hour');
    assert.equal(calls, shows.length);
  });
});

describe('appendRelated', () => {
  it('lists direct items first and adds only new related items', () => {
    const merged = appendRelated(['a', 'b'], ['b', 'c', 'c', 'd'], (x) => x);
    assert.deepEqual(
      merged.map((m) => [m.item, m.related]),
      [
        ['a', false],
        ['b', false],
        ['c', true],
        ['d', true],
      ]
    );
  });
});

describe('Super Search request rules', () => {
  it('sends only reasonable typed text', () => {
    assert.equal(superSearchQuery('  machine   learning '), 'machine learning');
    assert.equal(superSearchQuery('ab'), null);
    assert.equal(superSearchQuery('?!?!'), null);
    assert.equal(superSearchQuery('a'.repeat(SUPER_SEARCH_MAX_QUERY_CHARS + 1)), null);
  });

  it('keeps only short, distinct, new string terms', () => {
    const terms = parseSuperSearchTerms(
      {
        terms: [
          'Machine Learning',
          'machine learning',
          'AI',
          42,
          'x'.repeat(41),
          '  neural   nets ',
          ...Array.from({ length: 10 }, (_, i) => `term ${i}`),
        ],
      },
      'ai'
    );
    assert.deepEqual(terms.slice(0, 2), ['Machine Learning', 'neural nets']);
    assert.equal(terms.length, SUPER_SEARCH_MAX_TERMS);
    assert.deepEqual(parseSuperSearchTerms({ terms: 'nope' }, 'ai'), []);
    assert.deepEqual(parseSuperSearchTerms(null, 'ai'), []);
  });
});

type FetchCall = { url: string; init: RequestInit };

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function recordingFetch(respond: () => Promise<Response>) {
  const calls: FetchCall[] = [];
  const fetchImpl = ((url: string, init: RequestInit) => {
    calls.push({ url, init });
    return respond();
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

describe('fetchSuperSearchTerms', () => {
  const base = 'https://example.test/api/notes';

  it('posts only the typed words and returns validated terms', async () => {
    const { calls, fetchImpl } = recordingFetch(async () => jsonResponse({ terms: ['ML', 'AI'] }));
    const outcome = await fetchSuperSearchTerms({ query: 'ai', baseUrl: base, fetchImpl });
    assert.deepEqual(outcome, { kind: 'terms', terms: ['ML'] });
    assert.equal(calls[0].url, `${base}${SUPER_SEARCH_PATH}`);
    assert.equal(calls[0].init.method, 'POST');
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), { q: 'ai' });
    const headers = calls[0].init.headers as Record<string, string>;
    assert.deepEqual(Object.keys(headers).sort(), ['Accept', 'Content-Type']);
  });

  it('treats a missing route as unavailable and honours Retry-After on 429', async () => {
    const missing = recordingFetch(async () => jsonResponse({ error: 'NOT_FOUND' }, 404));
    assert.deepEqual(
      await fetchSuperSearchTerms({ query: 'ai', baseUrl: base, fetchImpl: missing.fetchImpl }),
      { kind: 'unavailable', retryAfterMs: SUPER_SEARCH_UNAVAILABLE_PAUSE_MS }
    );
    const limited = recordingFetch(async () => jsonResponse({}, 429, { 'Retry-After': '30' }));
    assert.deepEqual(
      await fetchSuperSearchTerms({ query: 'ai', baseUrl: base, fetchImpl: limited.fetchImpl }),
      { kind: 'unavailable', retryAfterMs: 30_000 }
    );
    const limitedNoHeader = recordingFetch(async () => jsonResponse({}, 429));
    assert.deepEqual(
      await fetchSuperSearchTerms({ query: 'ai', baseUrl: base, fetchImpl: limitedNoHeader.fetchImpl }),
      { kind: 'unavailable', retryAfterMs: SUPER_SEARCH_RATE_LIMIT_PAUSE_MS }
    );
  });

  it('fails quietly on server errors, network errors and timeouts', async () => {
    const broken = recordingFetch(async () => jsonResponse({}, 502));
    assert.deepEqual(
      await fetchSuperSearchTerms({ query: 'ai', baseUrl: base, fetchImpl: broken.fetchImpl }),
      { kind: 'failed' }
    );
    const offline = recordingFetch(async () => {
      throw new TypeError('Network request failed');
    });
    assert.deepEqual(
      await fetchSuperSearchTerms({ query: 'ai', baseUrl: base, fetchImpl: offline.fetchImpl }),
      { kind: 'failed' }
    );
    const hanging = recordingFetch(() => new Promise<Response>(() => {}));
    assert.deepEqual(
      await fetchSuperSearchTerms({
        query: 'ai',
        baseUrl: base,
        fetchImpl: hanging.fetchImpl,
        timeoutMs: 5,
      }),
      { kind: 'failed' }
    );
  });
});

function makeClient(outcomes: SuperSearchOutcome[], nowRef = { now: 0 }) {
  const asked: string[] = [];
  const client = new SuperSearchClient({
    now: () => nowRef.now,
    cacheEntries: 2,
    fetchTerms: async (query) => {
      asked.push(query);
      return outcomes.shift() ?? { kind: 'failed' };
    },
  });
  return { client, asked, nowRef };
}

const neverAborted = () => new AbortController().signal;

describe('SuperSearchClient', () => {
  it('caches answers per normalized query and evicts the least recently used', async () => {
    const { client, asked } = makeClient([
      { kind: 'terms', terms: ['a1'] },
      { kind: 'terms', terms: ['b1'] },
      { kind: 'terms', terms: ['c1'] },
    ]);
    assert.deepEqual(await client.load('Alpha', neverAborted()), ['a1']);
    assert.deepEqual(await client.load('ALPHA ', neverAborted()), ['a1']);
    await client.load('beta', neverAborted());
    client.cached('alpha');
    await client.load('gamma', neverAborted());
    assert.equal(client.cached('beta'), undefined);
    assert.deepEqual(client.cached('alpha'), ['a1']);
    assert.deepEqual(asked, ['Alpha', 'beta', 'gamma']);
  });

  it('keeps punctuation in the cache key, so C++ and C# are separate searches', async () => {
    const { client, asked } = makeClient([
      { kind: 'terms', terms: ['cpp'] },
      { kind: 'terms', terms: ['csharp'] },
    ]);
    assert.deepEqual(await client.load('C++ programming', neverAborted()), ['cpp']);
    assert.deepEqual(await client.load('C# programming', neverAborted()), ['csharp']);
    assert.deepEqual(asked, ['C++ programming', 'C# programming']);
  });

  it('does not cache failures and pauses after the server says unavailable', async () => {
    const { client, asked, nowRef } = makeClient([
      { kind: 'failed' },
      { kind: 'unavailable', retryAfterMs: 1_000 },
      { kind: 'terms', terms: ['t'] },
    ]);
    assert.equal(await client.load('alpha', neverAborted()), null);
    assert.equal(await client.load('alpha', neverAborted()), null);
    assert.equal(await client.load('alpha', neverAborted()), null);
    assert.deepEqual(asked, ['alpha', 'alpha']);
    nowRef.now = 1_000;
    assert.deepEqual(await client.load('alpha', neverAborted()), ['t']);
  });
});

function makeFakeClock(): SchedulerClock & { advance(ms: number): void } {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { due: number; fn: () => void }>();
  return {
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { due: now + ms, fn });
      return id;
    },
    clearTimeout(handle) {
      timers.delete(handle as number);
    },
    advance(ms) {
      now += ms;
      for (const [id, t] of [...timers.entries()].sort((a, b) => a[1].due - b[1].due)) {
        if (t.due <= now) {
          timers.delete(id);
          t.fn();
        }
      }
    },
  };
}

const flushPromises = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('SuperSearchScheduler', () => {
  function setup() {
    const clock = makeFakeClock();
    const started: { query: string; signal: AbortSignal; resolve: (o: SuperSearchOutcome) => void }[] =
      [];
    const client = new SuperSearchClient({
      fetchTerms: (query, signal) =>
        new Promise<SuperSearchOutcome>((resolve) => started.push({ query, signal, resolve })),
    });
    const heard: [string, string[]][] = [];
    const scheduler = new SuperSearchScheduler({ client, clock });
    const listen = (query: string, terms: string[]) => heard.push([query, terms]);
    return { clock, started, heard, scheduler, listen, client };
  }

  it('asks only for the text the user pauses on', () => {
    const { clock, started, scheduler, listen } = setup();
    scheduler.request('mac', listen);
    clock.advance(SUPER_SEARCH_DEBOUNCE_MS - 1);
    scheduler.request('machine', listen);
    clock.advance(SUPER_SEARCH_DEBOUNCE_MS);
    assert.deepEqual(
      started.map((s) => s.query),
      ['machine']
    );
  });

  it('aborts a superseded request and never reports its answer', async () => {
    const { clock, started, heard, scheduler, listen } = setup();
    scheduler.request('machine', listen);
    clock.advance(SUPER_SEARCH_DEBOUNCE_MS);
    scheduler.request('robots', listen);
    assert.equal(started[0].signal.aborted, true);
    started[0].resolve({ kind: 'terms', terms: ['old'] });
    clock.advance(SUPER_SEARCH_DEBOUNCE_MS);
    started[1].resolve({ kind: 'terms', terms: ['androids'] });
    await flushPromises();
    assert.deepEqual(heard, [['robots', ['androids']]]);
  });

  it('answers a cached query at once and stops on cancel', async () => {
    const { clock, started, heard, scheduler, listen } = setup();
    scheduler.request('machine', listen);
    clock.advance(SUPER_SEARCH_DEBOUNCE_MS);
    started[0].resolve({ kind: 'terms', terms: ['ml'] });
    await flushPromises();
    scheduler.request('Machine', listen);
    assert.deepEqual(heard[1], ['Machine', ['ml']]);
    scheduler.request('robots', listen);
    scheduler.cancel();
    clock.advance(SUPER_SEARCH_DEBOUNCE_MS);
    assert.equal(started.length, 1);
    scheduler.request(null, listen);
    clock.advance(SUPER_SEARCH_DEBOUNCE_MS);
    assert.equal(started.length, 1);
  });
});

// ---- Search box helpers built on the matcher ----------------------------------

function directoryRow(id: string, title: string, extra: Partial<IdentifiedDirectoryPodcast> = {}) {
  return {
    id,
    title,
    author: '',
    artworkUrl: '',
    feedUrl: `https://feeds.example.test/${id}.xml`,
    genres: [],
    ...extra,
  } as IdentifiedDirectoryPodcast;
}

function libraryShow(id: string, title: string, extra: Partial<Podcast> = {}): Podcast {
  return {
    id,
    feedUrl: `https://feeds.example.test/${id}.xml`,
    title,
    author: '',
    description: '',
    artworkUrl: '',
    categories: [],
    explicit: false,
    lastRefreshedAt: 0,
    subscribedAt: 0,
    settings: {} as Podcast['settings'],
    ...extra,
  };
}

describe('Add tab search helpers', () => {
  it('remembers directory rows newest first without duplicates', () => {
    const memory = new RecentDirectoryRows();
    memory.remember([directoryRow('a', 'Alpha'), directoryRow('b', 'Beta')]);
    memory.remember([directoryRow('c', 'Gamma'), directoryRow('a', 'Alpha')]);
    assert.deepEqual(
      memory.list().map((row) => row.id),
      ['c', 'a', 'b']
    );
  });

  it('offline: shows already in the library first, then remembered rows', () => {
    const library = [
      libraryShow('lib', 'Space Talk'),
      libraryShow('hidden', 'Space Preview', { notSubscribed: true }),
      libraryShow('media', 'Space Files', { isImportedMedia: true }),
    ];
    const remembered = [
      directoryRow('lib', 'Space Talk'),
      directoryRow('seen', 'Deep Space Radio', { hasVideo: true }),
      directoryRow('other', 'Cooking'),
    ];
    const rows = offlineDirectoryResults('space', library, remembered, 'all');
    assert.deepEqual(
      rows.map((row) => row.id),
      ['lib', 'seen']
    );
    assert.deepEqual(
      offlineDirectoryResults('space', [], remembered, 'audio').map((row) => row.id),
      ['lib']
    );
  });

  it('applies the media filter to library shows too', () => {
    const library = [libraryShow('talk', 'Space Talk'), libraryShow('tube', 'Space Video Hour')];
    const videoIds = showIdsWithVideo([
      { podcastId: 'talk', mediaType: 'audio' },
      { podcastId: 'tube', mediaType: 'video' },
    ]);
    const idsFor = (filter: 'all' | 'audio' | 'video') =>
      offlineDirectoryResults('space', library, [], filter, videoIds).map((row) => row.id);
    assert.deepEqual(idsFor('video'), ['tube']);
    assert.deepEqual(idsFor('audio'), ['talk']);
    assert.deepEqual(idsFor('all'), ['talk', 'tube']);
  });

  it('lists Super Search rows after the direct rows and skips the same show', () => {
    const direct = [directoryRow('a', 'AI Weekly')];
    const merged = mergeSuperSearchRows(direct, [directoryRow('a', 'AI Weekly'), directoryRow('ml', 'ML')]);
    assert.deepEqual(
      merged.rows.map((row) => row.id),
      ['a', 'ml']
    );
    assert.equal(merged.relatedFrom, 1);
    assert.equal(mergeSuperSearchRows(direct, [directoryRow('a', 'AI Weekly')]).relatedFrom, null);
  });
});

function readyNote(id: string, episodeTitle: string, summary: string): EpisodeNote {
  return {
    id,
    episodeKey: id,
    podcastTitle: 'Show',
    episodeTitle,
    feedUrl: 'https://feeds.example.test/show.xml',
    episodeGuid: id,
    mediaUrl: `https://cdn.example.test/${id}.mp3`,
    publishedAt: 0,
    listenedAt: 0,
    durationSec: 60,
    status: 'ready',
    summary,
    highlights: [],
    booksAndTools: [],
    peopleAndOrgs: [],
    links: [],
    figuresAndQuotes: [],
    tags: [],
    transcript: [],
    notesMarkdown: '',
    createdAt: 0,
    updatedAt: 0,
  };
}

describe('Super Search for notes', () => {
  it('finds accented and curly-quoted note text with a plain query', () => {
    const notes = [readyNote('n1', 'Café culture', 'Why we don’t sleep')];
    assert.equal(searchNotesLocally(notes, 'cafe').length, 1);
    assert.equal(searchNotesLocally(notes, "don't sleep").length, 1);
  });

  it('adds notes found only through related terms, marked in their reason', () => {
    const notes = [
      readyNote('n1', 'Robots at work', 'Factory robots and automation'),
      readyNote('n2', 'Neural networks', 'How machine learning models train'),
    ];
    const direct = searchNotesLocally(notes, 'robots');
    const related = superSearchNoteHits(notes, 'robots', ['machine learning'], direct);
    assert.deepEqual(
      direct.map((hit) => hit.note.id),
      ['n1']
    );
    assert.deepEqual(
      related.map((hit) => hit.note.id),
      ['n2']
    );
    assert.match(related[0].matchReason, /^Super Search • /);
    assert.deepEqual(superSearchNoteHits(notes, 'robots', [], direct), []);
  });

  it('keeps related notes when direct matches fill the list, and never relabels direct ones', () => {
    const directNotes = Array.from({ length: 40 }, (_, i) =>
      readyNote(`d${i}`, `Robots part ${i}`, 'Robots robots robots and machine learning')
    );
    const notes = [...directNotes, readyNote('r1', 'Neural networks', 'How machine learning models train')];
    const direct = searchNotesLocally(notes, 'robots');
    assert.equal(direct.length, 30);
    const related = superSearchNoteHits(notes, 'robots', ['machine learning'], direct);
    assert.deepEqual(
      related.map((hit) => hit.note.id),
      ['r1']
    );
  });

  it('defers snippet and transcript work until after slicing to limit while keeping identical top hits (Item 11)', () => {
    const transcriptReads = new Map<string, number>();
    const notes: EpisodeNote[] = Array.from({ length: 50 }, (_, i) => {
      const base = readyNote(
        `n${i}`,
        i < 10 ? `Quantum computing deep dive ${i}` : `Episode ${i}`,
        i < 10
          ? 'Quantum computing algorithms and quantum error correction'
          : 'Brief mention of quantum physics'
      );
      base.listenedAt = 1_700_000_000_000 + i * 1000;
      const segments = [
        { startSec: 12, endSec: 20, text: `Discussing quantum mechanics in episode ${i}` },
      ];
      Object.defineProperty(base, 'transcript', {
        enumerable: true,
        configurable: true,
        get() {
          transcriptReads.set(base.id, (transcriptReads.get(base.id) ?? 0) + 1);
          return segments;
        },
      });
      return base;
    });

    // Warm prepareNoteForSearch cache once
    const fullTop = searchNotesLocally(notes, 'quantum', { limit: 50 });
    assert.equal(fullTop.length, 50);

    // Clear read counts and run with limit=5 on warm cache: non-winners must skip snippet extraction
    transcriptReads.clear();
    const limited = searchNotesLocally(notes, 'quantum', { limit: 5 });
    assert.equal(limited.length, 5);
    assert.deepEqual(
      limited.map((h) => ({
        id: h.note.id,
        score: h.score,
        matchReason: h.matchReason,
        matchedQuote: h.matchedQuote,
        bestTimestampSec: h.bestTimestampSec,
        topicsCovered: h.topicsCovered,
      })),
      fullTop.slice(0, 5).map((h) => ({
        id: h.note.id,
        score: h.score,
        matchReason: h.matchReason,
        matchedQuote: h.matchedQuote,
        bestTimestampSec: h.bestTimestampSec,
        topicsCovered: h.topicsCovered,
      }))
    );

    // Only the 5 winning notes should have had their transcript touched for snippet extraction
    assert.ok(
      transcriptReads.size <= 5,
      `expected at most 5 notes to extract transcript snippets, got ${transcriptReads.size}`
    );
  });
});

function archivedItem(key: string, podcastTitle: string, episodeTitle: string): ArchivedEpisodeItem {
  return {
    episodeKey: key,
    podcastTitle,
    episodeTitle,
    bytes: 1,
    archivedAtMs: 1,
    monthlyCostMicros: 0,
    isShared: false,
    status: 'active',
  };
}

describe('Super Search for the Archive', () => {
  const shows = groupArchiveShows(
    [
      archivedItem('e1', 'Tech Talk', 'Robots everywhere'),
      archivedItem('e2', 'Tech Talk', 'Machine learning basics'),
      archivedItem('e3', 'Garden Hour', 'Machine learning for plants'),
      archivedItem('e4', 'Garden Hour', 'Roses'),
    ],
    []
  );

  it('appends related episodes to their show, then adds new shows, one section each', () => {
    const result = searchArchiveWithSuperSearch(shows, 'robots', ['machine learning']);
    assert.deepEqual(
      result.matches.map((m) => [m.show.title, m.episodes.map((e) => e.episodeKey)]),
      [
        ['Tech Talk', ['e1', 'e2']],
        ['Garden Hour', ['e3']],
      ]
    );
    assert.deepEqual([...result.relatedEpisodeKeys].sort(), ['e2', 'e3']);
  });

  it('is the plain Archive search without terms or without a query', () => {
    assert.deepEqual(searchArchiveWithSuperSearch(shows, 'roses', []).relatedEpisodeKeys.size, 0);
    assert.equal(searchArchiveWithSuperSearch(shows, '  ', ['roses']).matches.length, shows.length);
  });
});

describe('Caching fixes Round 1 — A6: Super Search empty/exhausted gating and in-flight dedupe', () => {
  it('canSuperSearchAddMatches is false for empty lists or when every item already matched', () => {
    assert.equal(canSuperSearchAddMatches(0, 0), false);
    assert.equal(canSuperSearchAddMatches(5, 5), false);
    assert.equal(canSuperSearchAddMatches(5, 6), false);
    assert.equal(canSuperSearchAddMatches(5, 0), true);
    assert.equal(canSuperSearchAddMatches(5, 4), true);
  });

  it('SuperSearchClient.load shares one in-flight request per normalized query and aborts upstream only when all waiters abort', async () => {
    const started: { query: string; signal: AbortSignal; resolve: (o: SuperSearchOutcome) => void }[] = [];
    const client = new SuperSearchClient({
      fetchTerms: (query, signal) =>
        new Promise<SuperSearchOutcome>((resolve) => started.push({ query, signal, resolve })),
    });

    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = client.load('Bitcoin', c1.signal);
    const p2 = client.load('  bitcoin  ', c2.signal);
    assert.equal(started.length, 1, 'concurrent loads for same normalized query share one fetch');

    // First waiter aborts; second waiter keeps upstream alive.
    c1.abort();
    assert.equal(await p1, null);
    assert.equal(started[0].signal.aborted, false);

    started[0].resolve({ kind: 'terms', terms: ['lightning'] });
    assert.deepEqual(await p2, ['lightning']);
    assert.deepEqual(client.cached('bitcoin'), ['lightning']);

    // When all waiters abort, upstream aborts too.
    const c3 = new AbortController();
    const c4 = new AbortController();
    const p3 = client.load('podcasts', c3.signal);
    const p4 = client.load('PODCASTS', c4.signal);
    assert.equal(started.length, 2);
    c3.abort();
    assert.equal(started[1].signal.aborted, false);
    c4.abort();
    assert.equal(started[1].signal.aborted, true);
    assert.deepEqual(await Promise.all([p3, p4]), [null, null]);
  });

  it('keeps SUPER_SEARCH_DEBOUNCE_MS at 350 and gates local Super Search screens without touching Add tab directory search', () => {
    assert.equal(SUPER_SEARCH_DEBOUNCE_MS, 350);
    const root = path.resolve(__dirname, '../../..');
    for (const rel of [
      'src/app/(tabs)/podcasts.tsx',
      'src/app/podcast/[id].tsx',
      'src/components/archive/useArchiveBrowser.ts',
      'src/components/notes/useNotesSearch.ts',
    ]) {
      const src = fs.readFileSync(path.join(root, rel), 'utf8');
      assert.ok(src.includes('canSuperSearchAddMatches('), `${rel} should gate Super Search with canSuperSearchAddMatches`);
    }
  });

  it('Astra F12: replacement load after last-waiter abort starts a fresh request and late abort settlement never clobbers it', async () => {
    const started: { query: string; signal: AbortSignal; resolve: (o: SuperSearchOutcome) => void }[] = [];
    const client = new SuperSearchClient({
      fetchTerms: (query, signal) =>
        new Promise<SuperSearchOutcome>((resolve) => started.push({ query, signal, resolve })),
    });

    const c1 = new AbortController();
    const p1 = client.load('Movies', c1.signal);
    assert.equal(started.length, 1);

    // Last waiter aborts, then a replacement query normalizing to the same key starts synchronously
    // BEFORE the aborted fetch's promise settles.
    c1.abort();
    assert.equal(started[0].signal.aborted, true);

    const c2 = new AbortController();
    const p2 = client.load('movies', c2.signal);
    assert.equal(started.length, 2, 'replacement query must NOT join the already-aborted in-flight entry');

    // Late settlement of aborted fetch 1 (even with unavailable) must not delete entry 2 or pause future searches.
    started[0].resolve({ kind: 'unavailable', retryAfterMs: 60_000 });
    assert.equal(await p1, null);

    // A third waiter for 'MOVIES' while fetch 2 is still in flight still shares fetch 2.
    const c3 = new AbortController();
    const p3 = client.load('MOVIES', c3.signal);
    assert.equal(started.length, 2, 'late cleanup of entry 1 must not remove live entry 2');

    started[1].resolve({ kind: 'terms', terms: ['cinema', 'film'] });
    assert.deepEqual(await Promise.all([p2, p3]), [
      ['cinema', 'film'],
      ['cinema', 'film'],
    ]);
  });

  it('Round 2 DeepSeek F5: load joins an already in-flight request even while pausedUntilMs is active', async () => {
    let now = 10_000;
    const started: { query: string; signal: AbortSignal; resolve: (o: SuperSearchOutcome) => void }[] = [];
    const client = new SuperSearchClient({
      now: () => now,
      fetchTerms: (query, signal) =>
        new Promise<SuperSearchOutcome>((resolve) => started.push({ query, signal, resolve })),
    });

    const cA = new AbortController();
    const cB = new AbortController();
    const pA = client.load('movies', cA.signal);
    const pB = client.load('cinema', cB.signal);
    assert.equal(started.length, 2);

    // Query A hits 429 unavailable and sets pausedUntilMs = now + 60_000.
    started[0].resolve({ kind: 'unavailable', retryAfterMs: 60_000 });
    assert.equal(await pA, null);

    // While paused, a new query C is blocked, BUT a second caller for in-flight query B joins B!
    assert.equal(await client.load('podcasts', new AbortController().signal), null);
    assert.equal(started.length, 2, 'pause blocks new network fetches');

    const pB2 = client.load('CINEMA', new AbortController().signal);
    assert.equal(started.length, 2, 'joining in-flight query during pause sends no extra fetch');

    started[1].resolve({ kind: 'terms', terms: ['film'] });
    assert.deepEqual(await Promise.all([pB, pB2]), [['film'], ['film']]);
    now += 60_000;
  });

  it('Astra F16: useNotesSearch gates Super Search on uncapped direct-match count when >30 notes match while keeping 30-item display cap', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../../src/components/notes/useNotesSearch.ts'),
      'utf8'
    );
    // Must NOT pass the 30-capped spruceLocalHits.length directly into canSuperSearchAddMatches.
    assert.equal(
      src.includes('canSuperSearchAddMatches(readyNotes.length, spruceLocalHits.length)'),
      false,
      'must not pass 30-capped spruceLocalHits.length to canSuperSearchAddMatches'
    );
    assert.ok(
      src.includes('selectLocalNoteHits(') && src.includes('canSuperSearchAddMatches(readyNotes.length, directSpruceMatchCount)'),
      'useNotesSearch must pass uncapped directSpruceMatchCount to canSuperSearchAddMatches'
    );

    const makeNote = (i: number, title: string): EpisodeNote => ({
      id: `note-${i}`,
      episodeKey: `${String(i).padStart(2, '0')}${'a'.repeat(62)}`,
      podcastTitle: 'Film Club',
      episodeTitle: title,
      feedUrl: 'https://feeds.example.com/film.xml',
      episodeGuid: `guid-${i}`,
      mediaUrl: `https://cdn.example.com/ep-${i}.mp3`,
      publishedAt: 1_700_000_000_000 + i * 1000,
      listenedAt: 1_700_000_000_000 + i * 1000,
      durationSec: 1800,
      status: 'ready',
      summary: title,
      highlights: [],
      booksAndTools: [],
      peopleAndOrgs: [],
      links: [],
      figuresAndQuotes: [],
      tags: [],
      transcript: [],
      notesMarkdown: '',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    });

    // 31 ready notes ALL directly matching "movies": display capped at 30, Super Search skipped!
    const all31 = Array.from({ length: 31 }, (_, i) => makeNote(i, `Great movies #${i}`));
    const full = selectLocalNoteHits(all31, 'movies', { limit: 30 });
    assert.equal(full.displayHits.length, 30, 'display list stays capped at 30');
    assert.equal(full.totalDirectMatches, 31, 'uncapped match count sees all 31 matching notes');
    assert.equal(canSuperSearchAddMatches(all31.length, full.totalDirectMatches), false);

    // 31 ready notes where 30 match "movies" and 1 does not: Super Search CAN still contribute!
    const partial31 = [...all31.slice(0, 30), makeNote(30, 'Gardening tips')];
    const partial = selectLocalNoteHits(partial31, 'movies', { limit: 30 });
    assert.equal(partial.displayHits.length, 30);
    assert.equal(partial.totalDirectMatches, 30);
    assert.equal(canSuperSearchAddMatches(partial31.length, partial.totalDirectMatches), true);
  });
});

function pickerPodcast(id: string, title: string, isImportedMedia = false): Podcast {
  return libraryShow(id, title, {
    author: 'Host',
    lastRefreshedAt: 1000,
    subscribedAt: 1000,
    isImportedMedia,
  });
}

function pickerEpisode(overrides: Partial<Episode> & { id: string; podcastId: string }): Episode {
  const { id, podcastId, ...rest } = overrides;
  return {
    id,
    podcastId,
    guid: id,
    title: `Episode ${id}`,
    description: '',
    descriptionHtml: '',
    mediaUrl: `https://cdn.example.test/${id}.mp3`,
    mediaType: 'audio',
    mimeType: 'audio/mpeg',
    fileSizeBytes: 0,
    pubDate: 10_000,
    durationMs: 1_800_000,
    positionMs: 0,
    isPlayed: false,
    isStarred: false,
    isArchived: false,
    downloadStatus: 'not_downloaded',
    downloadProgress: 0,
    addedAt: 10_000,
    updatedAt: 10_000,
    chapters: [],
    bookmarks: [],
    ...rest,
  };
}

describe('createContextualSearcher & CaptureEpisodePicker top-K selection (Item 9)', () => {
  it('reuses cached fields when context key is unchanged and refreshes when it changes', () => {
    let calls = 0;
    const search = createContextualSearcher<{ id: string; title: string; pid: string }, Record<string, string>>(
      (item, names) => names[item.pid] ?? '',
      (item, names) => {
        calls += 1;
        return { title: item.title, author: names[item.pid] };
      }
    );
    const items = [
      { id: 'e1', title: 'Alpha', pid: 'p1' },
      { id: 'e2', title: 'Beta', pid: 'p2' },
    ];
    assert.deepEqual(
      search(items, { p1: 'Science Hour', p2: 'History Daily' }, 'science').map((h) => h.item.id),
      ['e1']
    );
    assert.equal(calls, 2);

    // Different map reference, same context string per item -> zero re-normalizations.
    assert.deepEqual(
      search(items, { p1: 'Science Hour', p2: 'History Daily' }, 'history').map((h) => h.item.id),
      ['e2']
    );
    assert.equal(calls, 2);

    // Renamed show for p1 -> only e1 re-normalizes.
    assert.deepEqual(
      search(items, { p1: 'Astronomy Now', p2: 'History Daily' }, 'astronomy').map((h) => h.item.id),
      ['e1']
    );
    assert.equal(calls, 3);
  });

  it('matches legacy full-sort slice(0, 60) identically including tie stability and exclusions', () => {
    const p1 = pickerPodcast('p1', 'Tech Talks');
    const p2 = pickerPodcast('p2', 'Deep History');
    const pImp = pickerPodcast('p_imp', 'Imported Media', true);
    const podcastsById: Record<string, Podcast> = { p1, p2, p_imp: pImp };

    const episodes: Episode[] = [];
    for (let i = 0; i < 150; i++) {
      const pid = i % 15 === 0 ? 'p_imp' : i % 2 === 0 ? 'p1' : 'p2';
      episodes.push(
        pickerEpisode({
          id: `ep_${i}`,
          podcastId: pid,
          title: i % 3 === 0 ? `Special Quantum ${i}` : `Episode ${i}`,
          isArchived: i % 11 === 0,
          playedAt: i % 7 === 0 ? 500_000 + (i % 5) * 1000 : undefined,
          positionMs: i % 5 === 0 ? 12_000 : 0,
          updatedAt: 200_000 + (i % 4) * 500,
          pubDate: 100_000 + (i % 9) * 1000,
          addedAt: 90_000 + i,
        })
      );
    }

    const legacySelect = (query: string, limit = 60): Episode[] => {
      const eligible = episodes.filter(
        (ep) => !ep.isArchived && !podcastsById[ep.podcastId]?.isImportedMedia
      );
      const q = query.trim();
      const matching = q
        ? createSearcher((ep: Episode) => ({
            title: ep.title,
            author: podcastsById[ep.podcastId]?.title,
          }))(eligible, q, { order: 'original' }).map((h) => h.item)
        : eligible;
      return [...matching]
        .sort((a, b) => {
          const aRecent = a.playedAt || (a.positionMs > 0 ? a.updatedAt || a.addedAt : 0);
          const bRecent = b.playedAt || (b.positionMs > 0 ? b.updatedAt || b.addedAt : 0);
          if (aRecent !== bRecent) return bRecent - aRecent;
          return (b.pubDate || b.addedAt) - (a.pubDate || a.addedAt);
        })
        .slice(0, limit);
    };

    for (const q of ['', '   ', 'quantum', 'tech', 'deep history', '!!!']) {
      assert.deepEqual(
        selectTopCaptureEpisodes(episodes, podcastsById, q, 60).map((e) => e.id),
        legacySelect(q, 60).map((e) => e.id),
        `mismatch for query ${JSON.stringify(q)}`
      );
    }
  });
});

describe('countPlaylistMatches equivalence with evaluatePlaylist (Item 9)', () => {
  const nowMs = 1_700_000_000_000;
  const p1 = pickerPodcast('p1', 'Show A');
  const p2 = pickerPodcast('p2', 'Show B');
  p2.subscribedAt = nowMs - 2 * 86_400_000;
  const podcastsById: Record<string, Podcast> = { p1, p2 };

  const episodes: Episode[] = [
    pickerEpisode({ id: 'e1', podcastId: 'p1', pubDate: nowMs - 3_600_000, isStarred: true, downloadStatus: 'downloaded' }),
    pickerEpisode({ id: 'e2', podcastId: 'p1', pubDate: nowMs - 86_400_000 * 3, positionMs: 5000 }),
    pickerEpisode({ id: 'e3', podcastId: 'p1', pubDate: nowMs - 86_400_000 * 10, isPlayed: true }),
    pickerEpisode({ id: 'e4', podcastId: 'p2', pubDate: nowMs - 86_400_000 * 5, isPlayed: false }), // backlog of p2
    pickerEpisode({ id: 'e5', podcastId: 'p2', pubDate: nowMs - 3_600_000, mediaType: 'video', durationMs: 4_000_000 }),
    pickerEpisode({ id: 'e6', podcastId: 'p2', pubDate: nowMs - 1_800_000, isArchived: true }),
  ];

  const ruleCases: SmartPlaylistRules[] = [
    { ...DEFAULT_SMART_RULES },
    { ...DEFAULT_SMART_RULES, maxEpisodes: 2 },
    { ...DEFAULT_SMART_RULES, matchMode: 'any', playStatus: 'played', starred: 'starred' },
    { ...DEFAULT_SMART_RULES, podcastScope: 'include', podcastIds: ['p2'], playStatus: 'any' },
    { ...DEFAULT_SMART_RULES, podcastScope: 'exclude', podcastIds: ['p1'], mediaType: 'video' },
    { ...DEFAULT_SMART_RULES, downloadStatus: 'downloaded', playStatus: 'any' },
    { ...DEFAULT_SMART_RULES, duration: 'over_60m', playStatus: 'any' },
  ];

  it('returns the exact same count as evaluatePlaylist for every smart and manual case', () => {
    for (const rules of ruleCases) {
      const playlist: Playlist = {
        id: 'pl_test',
        name: 'Test',
        icon: 'list',
        isSmart: true,
        isBuiltIn: false,
        sortOrder: 'newest_first',
        continuousPlay: true,
        rules,
        manualEpisodeIds: [],
        displayOrder: 0,
        createdAt: nowMs,
        updatedAt: nowMs,
      };
      const expected = evaluatePlaylist(playlist, episodes, podcastsById, nowMs).length;
      const actual = countPlaylistMatches({
        isSmart: true,
        rules,
        episodes,
        podcastsById,
        nowMs,
      });
      assert.equal(actual, expected);
    }

    const manualPlaylist: Playlist = {
      id: 'pl_manual',
      name: 'Manual',
      icon: 'list',
      isSmart: false,
      isBuiltIn: false,
      sortOrder: 'manual',
      continuousPlay: true,
      rules: undefined,
      manualEpisodeIds: ['e1', 'missing_id', 'e6', 'e5'],
      displayOrder: 1,
      createdAt: nowMs,
      updatedAt: nowMs,
    };
    assert.equal(
      countPlaylistMatches({
        isSmart: false,
        manualEpisodeIds: manualPlaylist.manualEpisodeIds,
        episodes,
        podcastsById,
        nowMs,
      }),
      evaluatePlaylist(manualPlaylist, episodes, podcastsById, nowMs).length
    );
  });
});

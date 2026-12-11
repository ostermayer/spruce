import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { DirectoryPodcast } from '../../models/types';
import { mapITunesSearchItem } from '../discovery/appleDirectory';
import {
  APPLE_CHART_PATIENCE_MS,
  CHART_ENRICHMENT_DEADLINE_MS,
  clearV4vLookupCache,
  fetchTopPodcastsChart,
  isPrivateFeedUrl,
  isV4vLookupNegativelyCached,
  lookupPodcastIndexValueBlockDetailed,
  mapITunesSearchItemWithIdentity,
  mapPodcastIndexFeedWithIdentity,
  mergeDirectoryResults,
  seedV4vNegativeCache,
  STARTER_VIDEO_PODCASTS,
  TOP_CHART_DEADLINE_MS,
  TRENDING_PREFETCH_DELAY_MS,
  V4V_NEGATIVE_CACHE_TTL_MS,
} from '../discovery/directoryService';
import { storefrontLanguageFilter } from '../discovery/storefrontLanguages';
import { getNotesApiUrl } from '../notes/notesModel';
import {
  buildSubscribedShowIndex,
  directoryIdentityOf,
  findSubscribedPodcastId,
  podcastGuidForFeedUrl,
} from '../discovery/showIdentity';
import { skipTrimValueLabel, stepperButtonLabels } from '../utils/uiLabels';
import { classifyFeedPrivacy } from '../discovery/feedPrivacy';
import {
  DISCOVERY_TIMEOUT_MS,
  mapPodcastIndexFeed,
  PodcastIndexFeedRaw,
  searchPodcastIndex,
} from '../discovery/podcastIndexClient';
import {
  AppleChartEntry,
  buildRankedChart,
  PODCAST_INDEX_DEADLINE_MS,
  resolvePodcastIndexByItunesIds,
} from '../discovery/topChart';

// Regression tests for the 2026-12-04 multi-model review fixes (discovery batch).

const CREDS = { apiKey: 'key', apiSecret: 'secret' };
const APPLE_V2_CHART = 'https://rss.marketingtools.apple.com/api/v2/';
const ITUNES_LOOKUP = 'https://itunes.apple.com/lookup';
const PI_BY_ITUNES_ID = 'https://api.podcastindex.org/api/1.0/podcasts/byitunesid?id=';
const PI_TRENDING = 'https://api.podcastindex.org/api/1.0/podcasts/trending';
const APPLE_HOSTS = /^https:\/\/[^/]*apple\.com\//;
const CHART_IDS = Array.from({ length: 30 }, (_, i) => String(1000 + i));
const QUICK_IDS = new Set(CHART_IDS.slice(0, 2));
// Mocked timers do not cover setImmediate, so these rounds let real promise chains finish.
const SETTLE_ROUNDS = 20;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function settlePendingWork(): Promise<void> {
  for (let i = 0; i < SETTLE_ROUNDS; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** A request that hangs until its signal aborts, like a stalled host. Real fetch rejects at once on an aborted signal. */
function stallUntilAborted(signal: AbortSignal | null | undefined, onAbort: () => void = () => {}) {
  return new Promise<Response>((_, reject) => {
    const abort = () => {
      onAbort();
      reject(new Error('aborted'));
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort);
  });
}

type Settled<T> =
  | { state: 'pending' }
  | { state: 'fulfilled'; value: T }
  | { state: 'rejected'; error: unknown };

/** Returns a reader for a promise's current state, so a test can check it between timer ticks. */
function track<T>(promise: Promise<T>): () => Settled<T> {
  let settled: Settled<T> = { state: 'pending' };
  promise.then(
    (value) => (settled = { state: 'fulfilled', value }),
    (error: unknown) => (settled = { state: 'rejected', error })
  );
  return () => settled;
}

function requestUrl(input: string | URL | Request): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
}

async function withFetch(stub: typeof fetch, run: () => Promise<void>): Promise<void> {
  const origFetch = globalThis.fetch;
  globalThis.fetch = stub;
  try {
    await run();
  } finally {
    globalThis.fetch = origFetch;
  }
}

function piFeed(id: string): PodcastIndexFeedRaw {
  return { id: Number(id) + 9000, itunesId: Number(id), title: `PI ${id}`, url: `https://feeds.example.com/${id}.xml` };
}

function appleChartBody(ids: string[]) {
  return { feed: { results: ids.map((id) => ({ id, name: `Apple ${id}` })) } };
}

function itunesLookupBody(ids: string[]) {
  const results = ids.map((id) => ({
    collectionId: Number(id),
    collectionName: `iTunes ${id}`,
    feedUrl: `https://feeds.example.com/${id}.xml`,
  }));
  return { results };
}

describe('Top Podcasts: field-by-field merge of incomplete Podcast Index rows', () => {
  const chartEntry: AppleChartEntry = {
    itunesId: '500',
    title: 'Chart Title',
    author: 'Chart Artist',
    artworkUrl: 'https://is1-ssl.mzstatic.com/image/thumb/chart/600x600bb.jpg',
    genre: 'Comedy',
    summary: 'Chart summary',
  };

  it('fills missing Podcast Index fields from the iTunes Lookup row before the chart entry', () => {
    const pi = mapPodcastIndexFeed({ id: 7, itunesId: 500, url: 'https://feeds.example.com/pi.xml' });
    const itunes = mapITunesSearchItem({
      collectionId: 500,
      collectionName: 'Lookup Title',
      artistName: 'Lookup Artist',
      feedUrl: 'https://feeds.example.com/lookup.xml',
      artworkUrl600: 'https://is1-ssl.mzstatic.com/image/thumb/lookup/600x600bb.jpg',
      genres: ['Podcasts', 'History'],
      trackCount: 42,
    });
    assert.ok(pi && itunes);

    const [row] = buildRankedChart([chartEntry], new Map([['500', pi]]), new Map([['500', itunes]]), 10);
    assert.equal(row.id, pi.id, 'the Podcast Index row stays the base');
    assert.equal(row.feedUrl, 'https://feeds.example.com/pi.xml');
    assert.equal(row.source, 'podcastindex');
    assert.equal(row.title, 'Lookup Title', 'never "Untitled Podcast" when Apple has a title');
    assert.equal(row.author, 'Lookup Artist');
    assert.equal(row.artworkUrl, 'https://is1-ssl.mzstatic.com/image/thumb/lookup/600x600bb.jpg');
    assert.deepEqual(row.genres, ['History']);
    assert.equal(row.episodeCount, 42);
    assert.equal(row.description, 'Chart summary', 'the chart entry fills what the lookup lacks');
  });

  it('keeps populated Podcast Index fields and falls back to the chart entry without a lookup row', () => {
    const pi = mapPodcastIndexFeed({
      id: 8,
      itunesId: 500,
      url: 'https://feeds.example.com/pi.xml',
      author: 'PI Author',
      episodeCount: 12,
    });
    assert.ok(pi);

    const [row] = buildRankedChart([chartEntry], new Map([['500', pi]]), new Map(), 10);
    assert.equal(row.title, 'Chart Title');
    assert.equal(row.author, 'PI Author', 'a populated Podcast Index field wins');
    assert.equal(row.artworkUrl, chartEntry.artworkUrl);
    assert.deepEqual(row.genres, ['Comedy']);
    assert.equal(row.episodeCount, 12);
  });

  it('uses the placeholder title only when no source names the show', () => {
    const pi = mapPodcastIndexFeed({ id: 9, itunesId: 500, url: 'https://feeds.example.com/pi.xml' });
    assert.ok(pi);
    const [row] = buildRankedChart([{ itunesId: '500' }], new Map([['500', pi]]), new Map(), 10);
    assert.equal(row.title, 'Untitled Podcast');
    assert.equal(row.author, '');
    assert.deepEqual(row.genres, []);
  });
});

describe('Top Podcasts: direct Podcast Index enrichment deadline', () => {
  it('returns quick Podcast Index rows and Apple data for the rest once the deadline passes', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const piCalls: string[] = [];
    let abortedLookups = 0;
    const stub = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = requestUrl(input);
      if (url.startsWith(APPLE_V2_CHART)) return json(appleChartBody(CHART_IDS));
      if (url.startsWith(ITUNES_LOOKUP)) return json(itunesLookupBody(CHART_IDS));
      if (!url.startsWith(PI_BY_ITUNES_ID)) return json({}, 404);
      const id = url.slice(PI_BY_ITUNES_ID.length);
      piCalls.push(id);
      if (QUICK_IDS.has(id)) return json({ feed: piFeed(id) });
      return stallUntilAborted(init?.signal, () => abortedLookups++);
    }) as typeof fetch;

    await withFetch(stub, async () => {
      const readChart = track(
        fetchTopPodcastsChart(undefined, 30, 'us', undefined, { podcastIndexCreds: CREDS })
      );
      await settlePendingWork();
      assert.equal(readChart().state, 'pending', 'stalled lookups are still pending before the deadline');

      t.mock.timers.tick(PODCAST_INDEX_DEADLINE_MS);
      await settlePendingWork();
      const settled = readChart();
      assert.ok(settled.state === 'fulfilled', 'the chart returns at the enrichment deadline');
      const chart = settled.value;
      assert.equal(chart.length, CHART_IDS.length);
      assert.deepEqual(chart.slice(0, 2).map((p) => p.title), ['PI 1000', 'PI 1001']);
      assert.ok(chart.slice(2).every((p) => p.source === 'itunes'), 'Apple data fills the rest');
      assert.ok(piCalls.length < CHART_IDS.length, 'queued lookups stop at the deadline');
      assert.equal(abortedLookups, piCalls.length - QUICK_IDS.size, 'in-flight lookups are aborted');
    });
  });

  it('holds the deadline even when a lookup ignores the abort', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const stub = (async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url === `${PI_BY_ITUNES_ID}1000`) return json({ feed: piFeed('1000') });
      return new Promise<Response>(() => {});
    }) as typeof fetch;

    await withFetch(stub, async () => {
      const readFound = track(resolvePodcastIndexByItunesIds(['1000', '1001', '1002'], { creds: CREDS }));
      await settlePendingWork();
      t.mock.timers.tick(PODCAST_INDEX_DEADLINE_MS);
      await settlePendingWork();
      const settled = readFound();
      assert.ok(settled.state === 'fulfilled', 'resolves at the deadline');
      assert.deepEqual([...settled.value.keys()], ['1000']);
    });
  });
});

describe('E66/E67 feed privacy: tokens anywhere in the URL keep a feed private', () => {
  const privateFeeds: [string, string][] = [
    ['Substack private feed', 'https://api.substack.com/feed/podcast/1234567/private/0f1e2d3c-4b5a-4978-8a9b-0c1d2e3f4a5b.rss'],
    ['Supercast host', 'https://myshow.supercast.com/feeds/show'],
    ['Patreon host', 'https://WWW.PATREON.COM/rss/creator'],
    ['Memberful host', 'https://feeds.memberful.com/rss/show'],
    ['letters-and-digits path token', 'https://feeds.example.com/rss/aB3dE5fG7hJ9kL2mN4pQ6rS8tU'],
    ['UUID path segment', 'https://feeds.example.com/9b2f6d1e-3c4a-4b5e-8f70-1a2b3c4d5e6f/podcast.xml'],
    ['long hex path segment', 'https://feeds.example.com/u/0123456789abcdef01/feed.xml'],
    ['private path segment', 'https://example.com/shows/Private/feed.xml'],
    ['auth query key', 'https://feeds.example.com/show.xml?auth=x'],
    ['unknown query key', 'https://feeds.example.com/show.xml?format=rss&member=1'],
    ['token in a harmless query key', 'https://feeds.example.com/show.xml?feed=aB3dE5fG7hJ9kL2mN4pQ6rS8tU'],
    ['URL credentials', 'https://alice:pw@feeds.example.com/show.xml'],
    ['not a web URL', 'pine://imported-media'],
    ['empty URL', ''],
  ];
  const publicFeeds = [
    'https://feeds.megaphone.fm/ABC123',
    'https://feeds.megaphone.fm/GLT1412515089',
    'https://feeds.simplecast.com/54nAGcIl',
    'https://anchor.fm/s/1a2b3c4d/podcast/rss',
    'https://api.substack.com/feed/podcast/1234567.rss',
    'https://feeds.example.com/the-daily-show-2023-season-1/rss',
    'https://feeds.example.com/show.xml?format=rss',
    'https://feeds.example.com/show.xml?Format=rss&page=2#latest',
  ];

  it('marks path-token, private-path, private-host and unknown-query feeds as private', () => {
    for (const [label, url] of privateFeeds) assert.equal(isPrivateFeedUrl(url), true, label);
  });

  it('keeps short show ids and harmless query keys public', () => {
    for (const url of publicFeeds) assert.equal(isPrivateFeedUrl(url), false, url);
  });

  it('still treats saved credentials as private', () => {
    assert.equal(isPrivateFeedUrl('https://feeds.megaphone.fm/ABC123', { username: 'listener' }), true);
    assert.equal(isPrivateFeedUrl('https://feeds.megaphone.fm/ABC123', { hasPassword: true }), true);
  });

  it('waives only the path rule on hosts whose public path ids look like tokens', () => {
    const publicIdFeeds = [
      'https://www.omnycontent.com/d/playlist/e73c998e-6e60-432f-8610-ae210140c5b1/8a94442e-5a74-4fa2-8b8d-ae27003a8d6b/982f5071-765c-403d-969d-ae27003a8d83/podcast.rss',
      'https://feeds.redcircle.com/0ecfdfd7-fda1-4c3d-9515-476727f9df5e',
      'https://feeds.acast.com/public/shows/5e4b6a4b8f2b4a1c9f8b4567',
    ];
    for (const url of publicIdFeeds) {
      assert.equal(isPrivateFeedUrl(url), false, url);
      assert.equal(isPrivateFeedUrl(`${url}?token=abc`), true, `${url} with ?token=`);
      assert.equal(isPrivateFeedUrl(`${url}?auth=x`), true, `${url} with ?auth=`);
    }
    // Outside /public/, on a look-alike host, or under a `private` segment, the rules still apply.
    assert.equal(isPrivateFeedUrl('https://feeds.acast.com/shows/5e4b6a4b8f2b4a1c9f8b4567'), true);
    assert.equal(isPrivateFeedUrl('https://feeds.redcircle.com.evil.example/0ecfdfd7-fda1-4c3d-9515-476727f9df5e'), true);
    assert.equal(isPrivateFeedUrl('https://notomnycontent.com/d/e73c998e-6e60-432f-8610-ae210140c5b1'), true);
    assert.equal(isPrivateFeedUrl('https://feeds.redcircle.com/private/0ecfdfd7-fda1-4c3d-9515-476727f9df5e'), true);
  });

  it('names the rule that made a feed private', () => {
    assert.equal(classifyFeedPrivacy('https://feeds.example.com/a.xml', { hasPassword: true }), 'credentials');
    assert.equal(classifyFeedPrivacy('pine://imported-media'), 'not-web-url');
    assert.equal(classifyFeedPrivacy('https://www.patreon.com/rss/creator'), 'private-host');
    assert.equal(classifyFeedPrivacy('https://example.com/private/feed.xml'), 'private-path');
    assert.equal(classifyFeedPrivacy(privateFeeds[5][1]), 'path-token');
    assert.equal(classifyFeedPrivacy('https://feeds.example.com/show.xml?auth=x'), 'query');
    assert.equal(classifyFeedPrivacy('https://feeds.megaphone.fm/ABC123'), null);
  });

  it('reads percent-encoded path segments and a trailing-dot host the way a server does', () => {
    assert.equal(classifyFeedPrivacy('https://example.com/%70rivate/feed.xml'), 'private-path');
    assert.equal(
      classifyFeedPrivacy('https://feeds.example.com/%61%62%63%64%65%66%31%32%33%34%35%36%37%38%39%30%61%62%63%64/feed.xml'),
      'path-token'
    );
    assert.equal(classifyFeedPrivacy('https://www.patreon.com./rss/creator'), 'private-host');
    assert.equal(classifyFeedPrivacy('https://feeds.example.com/my%20show/feed.xml'), null);
    assert.equal(classifyFeedPrivacy('https://feeds.example.com/bad%E0%A4%A/feed.xml'), null);
  });
});

describe('E76 Top Podcasts: Apple\'s chart first, regional trending only as a fallback', () => {
  // Before the trending prefetch starts.
  const APPLE_EARLY_MS = TRENDING_PREFETCH_DELAY_MS / 2;
  // Slower than the trending prefetch, still inside Apple's patience window.
  const APPLE_SLOW_MS = (TRENDING_PREFETCH_DELAY_MS + APPLE_CHART_PATIENCE_MS) / 2;
  // Past Apple's patience window, still before the chart deadline.
  const APPLE_LATE_MS = (APPLE_CHART_PATIENCE_MS + TOP_CHART_DEADLINE_MS) / 2;
  const APPLE_ANSWER_DELAY_MS = { early: APPLE_EARLY_MS, slow: APPLE_SLOW_MS, late: APPLE_LATE_MS };
  const COMEDY = { genreId: 1303, category: 'Comedy' };

  type AppleMode = 'hang' | 'fail' | keyof typeof APPLE_ANSWER_DELAY_MS;
  type TrendingMode = 'hang' | 'fast' | 'empty';
  type LookupMode = 'fast' | 'slow' | 'hang';

  interface ChartStubModes {
    apple: AppleMode;
    trending: TrendingMode;
    /** The iTunes Lookup that enriches Apple's ranking; answers at once by default. */
    itunesLookup?: LookupMode;
    onAppleAbort?: () => void;
  }

  const startChart = (country = 'us', genre?: typeof COMEDY) =>
    track(
      fetchTopPodcastsChart(genre?.genreId, 30, country, undefined, {
        podcastIndexCreds: CREDS,
        podcastIndexCategory: genre?.category,
      })
    );
  const trendingUrls = (calls: string[]) => calls.filter((u) => u.startsWith(PI_TRENDING));
  const trendingParam = (calls: string[], name: string) =>
    new URL(trendingUrls(calls)[0]).searchParams.get(name);

  function answerAfter(delayMs: number, body: unknown): Promise<Response> {
    if (delayMs === 0) return Promise.resolve(json(body));
    return new Promise((resolve) => setTimeout(() => resolve(json(body)), delayMs));
  }

  function lookupAnswer(mode: LookupMode, signal: AbortSignal | null | undefined) {
    if (mode === 'hang') return stallUntilAborted(signal);
    return answerAfter(mode === 'slow' ? APPLE_SLOW_MS : 0, itunesLookupBody(['7']));
  }

  /** Apple's chart answers after its mode's delay; the iTunes lookup per its own mode. */
  function appleAnswer(url: string, modes: ChartStubModes, signal: AbortSignal | null | undefined) {
    if (modes.apple === 'hang') return stallUntilAborted(signal, modes.onAppleAbort);
    if (modes.apple === 'fail') return Promise.resolve(json({}, 500));
    if (url.startsWith(ITUNES_LOOKUP)) return lookupAnswer(modes.itunesLookup ?? 'fast', signal);
    return answerAfter(APPLE_ANSWER_DELAY_MS[modes.apple], appleChartBody(['7']));
  }

  function trendingAnswer(mode: TrendingMode, signal: AbortSignal | null | undefined) {
    if (mode === 'hang') return stallUntilAborted(signal);
    return Promise.resolve(json({ feeds: mode === 'fast' ? [piFeed('1')] : [] }));
  }

  /** Podcast Index has no row for Apple's show, so enrichment rests on the iTunes Lookup. */
  function chartStub(calls: string[], modes: ChartStubModes): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const url = requestUrl(input);
      calls.push(url);
      if (url.startsWith(PI_TRENDING)) return trendingAnswer(modes.trending, init?.signal);
      if (APPLE_HOSTS.test(url)) return appleAnswer(url, modes, init?.signal);
      return json({}, 404);
    }) as typeof fetch;
  }

  it('answers with Apple when its ranking lands after the trending prefetch but within patience', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls: string[] = [];
    await withFetch(chartStub(calls, { apple: 'slow', trending: 'fast' }), async () => {
      const readChart = startChart();
      t.mock.timers.tick(TRENDING_PREFETCH_DELAY_MS);
      await settlePendingWork();
      assert.equal(trendingUrls(calls).length, 1, 'a slow Apple prefetches trending');
      assert.equal(readChart().state, 'pending', 'prefetched trending is not shown while Apple may answer');

      t.mock.timers.tick(APPLE_SLOW_MS - TRENDING_PREFETCH_DELAY_MS);
      await settlePendingWork();
      const settled = readChart();
      assert.ok(settled.state === 'fulfilled');
      assert.deepEqual(settled.value.map((p) => p.title), ['iTunes 7'], 'Apple\'s chart, not trending');
    });
  });

  it('answers with regional trending only once Apple\'s patience runs out', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls: string[] = [];
    let abortedAppleCalls = 0;
    await withFetch(chartStub(calls, { apple: 'hang', trending: 'fast', onAppleAbort: () => abortedAppleCalls++ }), async () => {
      const readChart = startChart();
      await settlePendingWork();
      assert.equal(trendingUrls(calls).length, 0, 'no trending before the prefetch delay');

      t.mock.timers.tick(APPLE_CHART_PATIENCE_MS - 1);
      await settlePendingWork();
      assert.equal(trendingUrls(calls).length, 1);
      assert.equal(readChart().state, 'pending', 'Apple may still answer');

      t.mock.timers.tick(1);
      await settlePendingWork();
      const settled = readChart();
      assert.ok(settled.state === 'fulfilled', 'trending answers before the chart deadline');
      assert.deepEqual(settled.value.map((p) => p.title), ['PI 1']);
      assert.equal(trendingParam(calls, 'lang'), 'en,en-us', 'US trending is English only');
      assert.ok(abortedAppleCalls > 0, 'the hanging Apple request is cancelled');
    });
  });

  it('starts regional trending at once when Apple fails', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls: string[] = [];
    await withFetch(chartStub(calls, { apple: 'fail', trending: 'fast' }), async () => {
      const readChart = startChart('de');
      await settlePendingWork();
      const settled = readChart();
      assert.ok(settled.state === 'fulfilled', 'no patience wait after an Apple failure');
      assert.deepEqual(settled.value.map((p) => p.title), ['PI 1']);
      assert.equal(trendingParam(calls, 'lang'), 'de,de-de');
    });
  });

  it('sends no language filter for a storefront without one chart language', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls: string[] = [];
    await withFetch(chartStub(calls, { apple: 'fail', trending: 'fast' }), async () => {
      const readChart = startChart('in');
      await settlePendingWork();
      const settled = readChart();
      assert.ok(settled.state === 'fulfilled');
      assert.deepEqual(settled.value.map((p) => p.title), ['PI 1']);
      assert.equal(trendingParam(calls, 'lang'), null);
    });
  });

  it('holds genre trending to the same patience and language rules', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls: string[] = [];
    await withFetch(chartStub(calls, { apple: 'hang', trending: 'fast' }), async () => {
      const readChart = startChart('gb', COMEDY);
      t.mock.timers.tick(APPLE_CHART_PATIENCE_MS - 1);
      await settlePendingWork();
      assert.equal(readChart().state, 'pending');
      assert.equal(trendingParam(calls, 'cat'), 'Comedy');
      assert.equal(trendingParam(calls, 'lang'), 'en,en-us,en-gb');

      t.mock.timers.tick(1);
      await settlePendingWork();
      const settled = readChart();
      assert.ok(settled.state === 'fulfilled');
      assert.deepEqual(settled.value.map((p) => p.title), ['PI 1']);
    });
  });

  it('sends the language filter through the zero-key proxy too', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const proxyTrending = `${getNotesApiUrl()}/directory/trending?`;
    const proxyCalls: string[] = [];
    const stub = (async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (!url.startsWith(proxyTrending)) return json({}, 500);
      proxyCalls.push(url);
      return json({ available: true, feeds: [piFeed('1')] });
    }) as typeof fetch;

    await withFetch(stub, async () => {
      const readChart = track(fetchTopPodcastsChart(undefined, 30, 'fr'));
      await settlePendingWork();
      const settled = readChart();
      assert.ok(settled.state === 'fulfilled');
      assert.deepEqual(settled.value.map((p) => p.title), ['PI 1']);
      assert.equal(new URL(proxyCalls[0]).searchParams.get('lang'), 'fr,fr-fr');
    });
  });

  it('takes a late Apple ranking over empty trending', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls: string[] = [];
    await withFetch(chartStub(calls, { apple: 'late', trending: 'empty' }), async () => {
      const readChart = startChart();
      t.mock.timers.tick(APPLE_CHART_PATIENCE_MS);
      await settlePendingWork();
      assert.equal(readChart().state, 'pending', 'empty trending never answers the chart');

      t.mock.timers.tick(APPLE_LATE_MS - APPLE_CHART_PATIENCE_MS);
      await settlePendingWork();
      const settled = readChart();
      assert.ok(settled.state === 'fulfilled');
      assert.deepEqual(settled.value.map((p) => p.title), ['iTunes 7']);
    });
  });

  it('never requests trending when Apple\'s chart and its enrichment finish before the prefetch', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls: string[] = [];
    await withFetch(chartStub(calls, { apple: 'early', trending: 'fast' }), async () => {
      const readChart = startChart();
      t.mock.timers.tick(APPLE_EARLY_MS);
      await settlePendingWork();
      const settled = readChart();
      assert.ok(settled.state === 'fulfilled');
      assert.deepEqual(settled.value.map((p) => p.title), ['iTunes 7']);
      t.mock.timers.tick(TOP_CHART_DEADLINE_MS);
      await settlePendingWork();
      assert.equal(trendingUrls(calls).length, 0, 'Apple rows cancel the prefetch timer');
    });
  });

  it('keeps Apple\'s rows when enrichment finishes after trending is ready', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls: string[] = [];
    await withFetch(chartStub(calls, { apple: 'early', trending: 'fast', itunesLookup: 'slow' }), async () => {
      const readChart = startChart();
      t.mock.timers.tick(APPLE_EARLY_MS);
      await settlePendingWork();
      t.mock.timers.tick(APPLE_SLOW_MS - 1);
      await settlePendingWork();
      assert.equal(trendingUrls(calls).length, 1, 'the ranking does not cancel the trending prefetch');
      assert.equal(readChart().state, 'pending');

      t.mock.timers.tick(1);
      await settlePendingWork();
      const settled = readChart();
      assert.ok(settled.state === 'fulfilled');
      assert.deepEqual(settled.value.map((p) => p.title), ['iTunes 7'], 'enriched Apple rows beat ready trending');
    });
  });

  it('falls back to regional trending when Apple\'s early ranking cannot be enriched', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls: string[] = [];
    await withFetch(chartStub(calls, { apple: 'early', trending: 'fast', itunesLookup: 'hang' }), async () => {
      const readChart = startChart();
      t.mock.timers.tick(APPLE_EARLY_MS);
      await settlePendingWork();
      t.mock.timers.tick(CHART_ENRICHMENT_DEADLINE_MS - 1);
      await settlePendingWork();
      assert.equal(trendingUrls(calls).length, 1, 'the ranking does not cancel the trending prefetch');
      assert.equal(readChart().state, 'pending', 'enrichment may still yield Apple rows');

      t.mock.timers.tick(1);
      await settlePendingWork();
      const settled = readChart();
      assert.ok(settled.state === 'fulfilled', 'enrichment ends at its own deadline, before the chart deadline');
      assert.ok(APPLE_EARLY_MS + CHART_ENRICHMENT_DEADLINE_MS < TOP_CHART_DEADLINE_MS);
      assert.deepEqual(settled.value.map((p) => p.title), ['PI 1']);
      assert.equal(trendingParam(calls, 'lang'), 'en,en-us');
    });
  });

  it('answers empty at the chart deadline when every source hangs', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls: string[] = [];
    await withFetch(chartStub(calls, { apple: 'hang', trending: 'hang' }), async () => {
      const readChart = startChart();
      t.mock.timers.tick(APPLE_CHART_PATIENCE_MS);
      await settlePendingWork();
      assert.equal(readChart().state, 'pending');

      t.mock.timers.tick(TOP_CHART_DEADLINE_MS - APPLE_CHART_PATIENCE_MS);
      await settlePendingWork();
      const settled = readChart();
      assert.ok(settled.state === 'fulfilled', 'one deadline bounds the whole chain');
      assert.deepEqual(settled.value, []);
    });
  });
});

describe('E76 storefront language filters for trending', () => {
  // The notes-server proxy accepts up to 40 letters, commas, spaces and dashes.
  const PROXY_LANG_PATTERN = /^[A-Za-z, -]{1,40}$/;
  const SETTINGS_REGIONS = ['us', 'ca', 'gb', 'au', 'de', 'fr', 'jp'];

  it('sends the bare code, the home-region tag and the storefront\'s own tag', () => {
    assert.equal(storefrontLanguageFilter('us'), 'en,en-us');
    assert.equal(storefrontLanguageFilter('gb'), 'en,en-us,en-gb');
    assert.equal(storefrontLanguageFilter('AT'), 'de,de-de,de-at');
    assert.equal(storefrontLanguageFilter('pt'), 'pt,pt-br,pt-pt');
    assert.equal(storefrontLanguageFilter('jp'), 'ja,ja-jp');
  });

  it('gives every region in Settings a filter the proxy accepts', () => {
    for (const region of SETTINGS_REGIONS) {
      assert.match(storefrontLanguageFilter(region) ?? '', PROXY_LANG_PATTERN, region);
    }
  });

  it('leaves storefronts without one chart language unfiltered', () => {
    for (const region of ['in', 'zz', '', 'constructor']) {
      assert.equal(storefrontLanguageFilter(region), undefined, region);
    }
  });
});

describe('E77 JSON fetch deadline covers the body', () => {
  it('rejects a response whose body stalls after the headers', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const stalledBody = (async () =>
      new Response(new ReadableStream({ start() {} }), { status: 200 })) as typeof fetch;

    await withFetch(stalledBody, async () => {
      const readSearch = track(searchPodcastIndex('history', CREDS));
      await settlePendingWork();
      assert.equal(readSearch().state, 'pending', 'headers arrived; the body has not');

      t.mock.timers.tick(DISCOVERY_TIMEOUT_MS);
      await settlePendingWork();
      const settled = readSearch();
      assert.ok(settled.state === 'rejected', 'the stalled body rejects at the deadline');
      assert.match(String(settled.error), /timed out/);
    });
  });
});

describe('E78 display merge collapses feed URL variants', () => {
  const row = (id: string, feedUrl: string, extra: Partial<DirectoryPodcast> = {}): DirectoryPodcast => ({
    id,
    title: id,
    author: '',
    artworkUrl: '',
    feedUrl,
    genres: [],
    ...extra,
  });

  it('merges feeds that differ only by a trailing slash or a fragment', () => {
    const merged = mergeDirectoryResults(
      [row('first', 'https://feeds.example.com/show/feed')],
      [
        row('slash', 'https://feeds.example.com/show/feed/', { author: 'Filled In' }),
        row('fragment', 'https://feeds.example.com/show/feed#latest'),
        row('query-a', 'https://feeds.example.com/q?id=1'),
        row('query-b', 'https://feeds.example.com/q?id=2'),
        row('query-slash', 'https://feeds.example.com/q?next=/'),
        row('query-no-slash', 'https://feeds.example.com/q?next='),
      ]
    );
    assert.deepEqual(merged.map((p) => p.id), ['first', 'query-a', 'query-b', 'query-slash', 'query-no-slash']);
    assert.equal(merged[0].feedUrl, 'https://feeds.example.com/show/feed', 'the first row keeps its URL');
    assert.equal(merged[0].author, 'Filled In', 'the duplicate still fills missing fields');
  });
});

describe('X12 follow-up: "Added" matches a subscription by show, not only feed URL', () => {
  // Real "hard fork" answers: Podcast Index and Apple list the show at two simplecast feeds.
  const PI_FEED = 'https://feeds.simplecast.com/l2i9YnTd';
  const APPLE_FEED = 'https://feeds.simplecast.com/6HKOhNgS';
  const HARD_FORK_ITUNES_ID = 1528594034;
  const piRow = mapPodcastIndexFeedWithIdentity({
    id: 1026613,
    podcastGuid: '03667b69-8f08-5c0a-924e-5e28e2782cca',
    title: 'Hard Fork',
    url: PI_FEED,
    itunesId: HARD_FORK_ITUNES_ID,
  })!;
  const appleRow = mapITunesSearchItemWithIdentity({
    collectionId: HARD_FORK_ITUNES_ID,
    collectionName: 'Hard Fork',
    feedUrl: APPLE_FEED,
  })!;

  it('derives the Podcasting 2.0 GUID from the feed URL', () => {
    // The spec's own example feed and its published GUID.
    const specGuid = '917393e3-1b1e-5cef-ace4-edaa54e1f810';
    assert.equal(podcastGuidForFeedUrl('https://mp3s.nashownotes.com/pc20rss.xml'), specGuid);
    assert.equal(podcastGuidForFeedUrl('http://mp3s.nashownotes.com/pc20rss.xml/'), specGuid);
    assert.equal(podcastGuidForFeedUrl(PI_FEED), piRow.podcastGuid);
  });

  it('matches a merged row through the duplicate feed URL', () => {
    const [merged] = mergeDirectoryResults([piRow], [appleRow]);
    assert.deepEqual(merged.alternateFeedUrls, [APPLE_FEED]);
    const index = buildSubscribedShowIndex([{ id: 'pod_apple', feedUrl: APPLE_FEED }]);
    assert.equal(findSubscribedPodcastId(merged, index), 'pod_apple');
  });

  it('matches a row whose podcast GUID comes from the subscribed feed URL', () => {
    const moved = { ...piRow, feedUrl: 'https://new-host.example.com/hard-fork.xml' };
    const index = buildSubscribedShowIndex([{ id: 'pod_pi', feedUrl: PI_FEED }]);
    assert.equal(findSubscribedPodcastId(moved, index), 'pod_pi');
  });

  it('matches by iTunes id once a show was added from a directory row', () => {
    const index = buildSubscribedShowIndex([{ id: 'pod_pi', feedUrl: PI_FEED }], {
      pod_pi: directoryIdentityOf(piRow),
    });
    assert.equal(findSubscribedPodcastId(appleRow, index), 'pod_pi');
  });

  it('treats http and https of one feed as the same subscription', () => {
    const index = buildSubscribedShowIndex([{ id: 'pod_http', feedUrl: 'http://feeds.simplecast.com/6HKOhNgS/' }]);
    assert.equal(findSubscribedPodcastId(appleRow, index), 'pod_http');
  });

  it('keeps other shows unmatched', () => {
    const index = buildSubscribedShowIndex([{ id: 'pod_other', feedUrl: 'https://feeds.example.com/other.xml' }], {
      pod_other: { itunesId: '42' },
    });
    assert.equal(findSubscribedPodcastId(piRow, index), undefined);
    assert.equal(findSubscribedPodcastId(appleRow, index), undefined);
  });

  it('chart rows keep Apple\'s id and feed next to the Podcast Index feed', () => {
    const pi = mapPodcastIndexFeed({ id: 1026613, itunesId: HARD_FORK_ITUNES_ID, url: PI_FEED })!;
    const itunes = mapITunesSearchItem({ collectionId: HARD_FORK_ITUNES_ID, collectionName: 'Hard Fork', feedUrl: APPLE_FEED })!;
    const id = String(HARD_FORK_ITUNES_ID);
    const [row] = buildRankedChart([{ itunesId: id }], new Map([[id, pi]]), new Map([[id, itunes]]), 10);
    assert.equal(row.feedUrl, PI_FEED);
    assert.equal(row.itunesId, id);
    assert.deepEqual(row.alternateFeedUrls, [APPLE_FEED]);
    const index = buildSubscribedShowIndex([{ id: 'pod_apple', feedUrl: APPLE_FEED }]);
    assert.equal(findSubscribedPodcastId(row, index), 'pod_apple');
  });
});

describe('X06/X16 settings steppers name their setting', () => {
  it('shows the trim value or Off', () => {
    assert.equal(skipTrimValueLabel(0), 'Off');
    assert.equal(skipTrimValueLabel(30), '30s');
  });

  it('labels each stepper button with the action and the setting', () => {
    assert.deepEqual(stepperButtonLabels('Skip Intro'), {
      decrease: 'Decrease skip intro',
      increase: 'Increase skip intro',
    });
  });
});

describe('U2 Video Podcasts chart never passes off the starter shows as live', () => {
  const ITUNES_SEARCH = 'https://itunes.apple.com/search';
  const LIVE_VIDEO_SHOW = {
    collectionId: 4242,
    collectionName: 'Live Video Show',
    feedUrl: 'https://feeds.example.com/live-video.xml',
  };
  const videoChart = () =>
    fetchTopPodcastsChart(undefined, 30, 'us', undefined, {
      genreKey: 'video',
      podcastIndexCreds: CREDS,
    });
  const isStarter = (row: DirectoryPodcast) =>
    STARTER_VIDEO_PODCASTS.some((starter) => starter.feedUrl === row.feedUrl);

  it('is empty when every source fails', async () => {
    const offline = (async () => {
      throw new Error('offline');
    }) as typeof fetch;
    await withFetch(offline, async () => {
      assert.deepEqual(await videoChart(), []);
    });
  });

  it('is empty when the sources answer with no video shows', async () => {
    const noShows = (async () => json({ feeds: [], results: [] })) as typeof fetch;
    await withFetch(noShows, async () => {
      assert.deepEqual(await videoChart(), []);
    });
  });

  it('adds the starter shows to a live answer', async () => {
    const itunesOnly = (async (input: string | URL | Request) =>
      requestUrl(input).startsWith(ITUNES_SEARCH)
        ? json({ results: [LIVE_VIDEO_SHOW] })
        : json({}, 500)) as typeof fetch;
    await withFetch(itunesOnly, async () => {
      const chart = await videoChart();
      assert.ok(chart.some((row) => row.feedUrl === LIVE_VIDEO_SHOW.feedUrl));
      assert.ok(chart.some(isStarter));
    });
  });
});

describe('Battery audit: V4V directory lookup 30-day negative caching', () => {
  it('caches definitive negative V4V responses for 30 days and skips redundant HTTP requests', async () => {
    clearV4vLookupCache();
    let fetchCount = 0;
    const feedUrl = 'https://feeds.example.com/no-v4v-show.xml';
    const stub = (async () => {
      fetchCount += 1;
      return json({ available: true, feed: { id: 10, title: 'No V4V', url: feedUrl } });
    }) as typeof fetch;

    const t0 = 1_700_000_000_000;
    await withFetch(stub, async () => {
      const first = await lookupPodcastIndexValueBlockDetailed(feedUrl, { nowMs: t0 });
      assert.equal(first.valueBlock, undefined);
      assert.equal(first.authoritative, true);
      assert.equal(first.fromCache, false);
      assert.equal(fetchCount, 1);
      assert.equal(isV4vLookupNegativelyCached(feedUrl, t0 + 1000), true);

      // Second call within 30 days hits cache with ZERO network calls
      const second = await lookupPodcastIndexValueBlockDetailed(feedUrl, {
        nowMs: t0 + V4V_NEGATIVE_CACHE_TTL_MS - 1_000,
      });
      assert.equal(second.valueBlock, undefined);
      assert.equal(second.fromCache, true);
      assert.equal(fetchCount, 1);

      // After 30 days, re-queries the directory
      const third = await lookupPodcastIndexValueBlockDetailed(feedUrl, {
        nowMs: t0 + V4V_NEGATIVE_CACHE_TTL_MS + 1_000,
      });
      assert.equal(third.fromCache, false);
      assert.equal(fetchCount, 2);
    });
    clearV4vLookupCache();
  });

  it('never negative-caches transient network/500 errors and honors seeded kv_store cache', async () => {
    clearV4vLookupCache();
    let fetchCount = 0;
    const feedUrl = 'https://feeds.example.com/flaky-show.xml';
    const failStub = (async () => {
      fetchCount += 1;
      return json({}, 503);
    }) as typeof fetch;

    const t0 = 1_700_000_000_000;
    await withFetch(failStub, async () => {
      const res = await lookupPodcastIndexValueBlockDetailed(feedUrl, { nowMs: t0 });
      assert.equal(res.authoritative, false);
      assert.equal(isV4vLookupNegativelyCached(feedUrl, t0 + 1000), false);
      assert.equal(fetchCount, 1);
    });

    // Seeding persisted kv_store negative timestamps suppresses cold-launch HTTP calls
    seedV4vNegativeCache({ [feedUrl]: t0 });
    await withFetch(failStub, async () => {
      const res = await lookupPodcastIndexValueBlockDetailed(feedUrl, { nowMs: t0 + 5_000 });
      assert.equal(res.fromCache, true);
      assert.equal(fetchCount, 1);
    });
    clearV4vLookupCache();
  });

  it('DeepSeek M1: direct Podcast Index 429/503 errors are non-authoritative and never 30-day cached, while 404/empty 200 are authoritative', async () => {
    clearV4vLookupCache();
    const t0 = 1_700_000_000_000;

    for (const status of [429, 503]) {
      const feedUrl = `https://feeds.example.com/pi-transient-${status}.xml`;
      let calls = 0;
      const stub = (async () => {
        calls += 1;
        return json({}, status);
      }) as typeof fetch;

      await withFetch(stub, async () => {
        const res = await lookupPodcastIndexValueBlockDetailed(feedUrl, {
          podcastIndexCreds: CREDS,
          nowMs: t0,
        });
        assert.equal(res.valueBlock, undefined);
        assert.equal(res.authoritative, false, `HTTP ${status} must not be treated as authoritative miss`);
        assert.equal(res.fromCache, false);
        assert.equal(isV4vLookupNegativelyCached(feedUrl, t0 + 1_000), false);
        assert.equal(calls, 1);
      });
    }

    // HTTP 404 from Podcast Index is an authoritative miss and gets 30-day negative cached
    const missingFeedUrl = 'https://feeds.example.com/pi-not-found.xml';
    let notFoundCalls = 0;
    const notFoundStub = (async () => {
      notFoundCalls += 1;
      return json({}, 404);
    }) as typeof fetch;
    await withFetch(notFoundStub, async () => {
      const res = await lookupPodcastIndexValueBlockDetailed(missingFeedUrl, {
        podcastIndexCreds: CREDS,
        nowMs: t0,
      });
      assert.equal(res.valueBlock, undefined);
      assert.equal(res.authoritative, true);
      assert.equal(res.fromCache, false);
      assert.equal(isV4vLookupNegativelyCached(missingFeedUrl, t0 + 1_000), true);
      assert.equal(notFoundCalls, 1);
    });

    // HTTP 200 with empty feed array is also an authoritative miss
    const emptyFeedUrl = 'https://feeds.example.com/pi-empty-200.xml';
    const emptyStub = (async () => json({ feed: [] }, 200)) as typeof fetch;
    await withFetch(emptyStub, async () => {
      const res = await lookupPodcastIndexValueBlockDetailed(emptyFeedUrl, {
        podcastIndexCreds: CREDS,
        nowMs: t0,
      });
      assert.equal(res.valueBlock, undefined);
      assert.equal(res.authoritative, true);
      assert.equal(isV4vLookupNegativelyCached(emptyFeedUrl, t0 + 1_000), true);
    });

    clearV4vLookupCache();
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { DirectoryPodcast, Episode, Podcast } from '../../models/types';
import { setPreviewHandoff, takePreviewHandoff } from '../discovery/previewHandoff';
import { canLoadPreviewFeed, previewFeedUrl, resolvePreviewTarget, previewEpisodes, previewTarget, previewContent, hiddenFeedLookup, showRoute, previewHeader } from '../discovery/previewModel';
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
  directoryRowsMatchShow,
  findSubscribedPodcastId,
  IdentifiedDirectoryPodcast,
  podcastGuidForFeedUrl,
} from '../discovery/showIdentity';
import {
  directoryIdentityOf,
  exceedsStoredIdentityLimit,
  identitiesAfterFeedMove,
  MAX_STORED_FEED_URLS,
  MAX_STORED_IDENTITIES,
  mergeDirectoryIdentities,
  parseStoredDirectoryIdentities,
  readSavedIdentitiesJson,
} from '../discovery/savedShowIdentities';
import { skipTrimValueLabel, stepperButtonLabels } from '../utils/uiLabels';
import { classifyFeedPrivacy } from '../discovery/feedPrivacy';
import {
  DISCOVERY_TIMEOUT_MS,
  itunesIdOf,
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

  it('still matches by iTunes id after the saved identities come back on the next launch', () => {
    const library = [{ id: 'pod_pi', feedUrl: PI_FEED }];
    assert.equal(findSubscribedPodcastId(appleRow, buildSubscribedShowIndex(library)), undefined);
    const saved = JSON.stringify({ pod_pi: directoryIdentityOf(piRow) });
    const loaded = parseStoredDirectoryIdentities(JSON.parse(saved), new Set(['pod_pi']));
    assert.deepEqual(loaded, { pod_pi: directoryIdentityOf(piRow) });
    assert.equal(findSubscribedPodcastId(appleRow, buildSubscribedShowIndex(library, loaded)), 'pod_pi');
  });

  it('drops saved identities of shows no longer in the library, and malformed fields', () => {
    const raw = {
      pod_gone: { itunesId: '1528594034' },
      pod_kept: {
        itunesId: 1528594034,
        podcastGuid: '  ',
        alternateFeedUrls: ['javascript:alert(1)', 'file:///feed.xml', 7, ' https://feeds.example.com/a.xml '],
      },
      pod_empty: { itunesId: '', alternateFeedUrls: 'https://feeds.example.com/b.xml' },
      pod_list: ['https://feeds.example.com/c.xml'],
    };
    const ids = new Set(['pod_kept', 'pod_empty', 'pod_list']);
    assert.deepEqual(parseStoredDirectoryIdentities(raw, ids), {
      pod_kept: { alternateFeedUrls: ['https://feeds.example.com/a.xml'] },
    });
    for (const garbage of [undefined, null, 'x', 42, [raw]]) {
      assert.deepEqual(parseStoredDirectoryIdentities(garbage, ids), {});
    }
  });

  it('caps the feed URLs a saved identity keeps', () => {
    const feeds = Array.from({ length: MAX_STORED_FEED_URLS + 5 }, (_, i) => `https://feeds.example.com/${i}.xml`);
    const loaded = parseStoredDirectoryIdentities({ pod_pi: { alternateFeedUrls: feeds } }, new Set(['pod_pi']));
    assert.deepEqual(loaded.pod_pi.alternateFeedUrls, feeds.slice(0, MAX_STORED_FEED_URLS));
  });

  it('filters junk feeds before the cap, so they never push a valid feed out', () => {
    const junk = ['http://', 'https://', 'ftp://feeds.example.com/x.xml', 'not a url', 'mailto:feeds@example.com'];
    const padded = Array.from({ length: MAX_STORED_FEED_URLS }, (_, i) => junk[i % junk.length]);
    const valid = 'https://feeds.example.com/valid.xml';
    const loaded = parseStoredDirectoryIdentities({ pod_pi: { alternateFeedUrls: [...padded, valid] } }, new Set(['pod_pi']));
    assert.deepEqual(loaded.pod_pi.alternateFeedUrls, [valid]);
  });

  it('keeps a podcast GUID only when it is a UUID', () => {
    const ids = new Set(['pod_pi']);
    for (const placeholder of ['unknown', 'none', '00000000-0000-0000-0000-000000000000', 'guid-1']) {
      const row = { ...piRow, podcastGuid: placeholder };
      assert.equal(directoryIdentityOf(row).podcastGuid, undefined, placeholder);
      const loaded = parseStoredDirectoryIdentities({ pod_pi: { itunesId: '1', podcastGuid: placeholder } }, ids);
      assert.deepEqual(loaded, { pod_pi: { itunesId: '1' } }, placeholder);
    }
    const upper = '03667B69-8F08-5C0A-924E-5E28E2782CCA';
    assert.equal(directoryIdentityOf({ ...piRow, podcastGuid: upper }).podcastGuid, upper.toLowerCase());
  });

  it('never saves a feed login, and cleans one already saved', () => {
    const credentialed = 'https://listener:hunter2@feeds.example.com/members.xml';
    const clean = 'https://feeds.example.com/members.xml';
    const identity = directoryIdentityOf({ ...appleRow, feedUrl: credentialed });
    assert.deepEqual(identity.alternateFeedUrls, [clean]);
    assert.ok(!JSON.stringify(identity).includes('hunter2'));
    const loaded = parseStoredDirectoryIdentities({ pod_m: { alternateFeedUrls: [credentialed] } }, new Set(['pod_m']));
    assert.deepEqual(loaded, { pod_m: { alternateFeedUrls: [clean] } });
    // Matching ignores the login, so the cleaned alias still names the show.
    const index = buildSubscribedShowIndex([{ id: 'pod_m', feedUrl: 'https://feeds.example.com/other.xml' }], loaded);
    assert.equal(findSubscribedPodcastId({ ...appleRow, itunesId: undefined, feedUrl: credentialed }, index), 'pod_m');
  });

  it('never lets a saved feed alias outvote a conflicting iTunes id or an unshared GUID', () => {
    const alias = 'https://feeds.example.com/shared.xml';
    const showA = { id: 'pod_a', feedUrl: 'https://feeds.example.com/a.xml' };
    const showB = { id: 'pod_b', feedUrl: 'https://feeds.example.com/b.xml' };
    const saved = { pod_a: { itunesId: '101', alternateFeedUrls: [alias] }, pod_b: { itunesId: '202' } };
    const index = buildSubscribedShowIndex([showA, showB], saved);
    const rowAt = (itunesId: string | undefined, podcastGuid?: string) =>
      ({ ...appleRow, feedUrl: alias, itunesId, podcastGuid });
    assert.equal(findSubscribedPodcastId(rowAt('202'), index), 'pod_b', 'the id wins over the alias');
    assert.equal(findSubscribedPodcastId(rowAt('303'), index), undefined, 'a conflicting id is another show');
    assert.equal(findSubscribedPodcastId(rowAt(undefined), index), 'pod_a', 'no id: the alias still matches');
    assert.equal(findSubscribedPodcastId(rowAt('101'), index), 'pod_a');
    const guidIndex = buildSubscribedShowIndex([showA], { pod_a: { podcastGuid: piRow.podcastGuid, alternateFeedUrls: [alias] } });
    const otherGuid = '917393e3-1b1e-5cef-ace4-edaa54e1f810';
    assert.equal(findSubscribedPodcastId(rowAt(undefined, otherGuid), guidIndex), undefined);
    // The show's own feed is the subscription itself, whatever a directory says about it.
    assert.equal(findSubscribedPodcastId({ ...rowAt('303'), feedUrl: showA.feedUrl }, index), 'pod_a');
  });

  it('saves only the subscribed feed when a merge joined feeds on different hosts', () => {
    const crossHost = { ...piRow, alternateFeedUrls: ['https://other-host.example.net/feed.xml', APPLE_FEED] };
    assert.deepEqual(directoryIdentityOf(crossHost).alternateFeedUrls, [PI_FEED]);
    const sameHost = { ...piRow, alternateFeedUrls: [APPLE_FEED] };
    assert.deepEqual(directoryIdentityOf(sameHost).alternateFeedUrls, [PI_FEED, APPLE_FEED]);
  });

  it('merges the saved identities under this session\'s after a failed read at launch', () => {
    const ids = new Set(['pod_old', 'pod_new']);
    const saved = { pod_old: { itunesId: '1' }, pod_new: { itunesId: '2' }, pod_gone: { itunesId: '3' } };
    const session = { pod_new: { itunesId: '22' } };
    assert.deepEqual(mergeDirectoryIdentities(saved, session, { podcastIds: ids }), {
      pod_old: { itunesId: '1' },
      pod_new: { itunesId: '22' },
    });
    assert.deepEqual(mergeDirectoryIdentities(undefined, session, { podcastIds: ids }), session);
    assert.deepEqual(mergeDirectoryIdentities(saved, { pod_new: { alternateFeedUrls: ['https://example.org/rss'] } },
      { podcastIds: ids }).pod_new, { itunesId: '2', alternateFeedUrls: ['https://example.org/rss'] });
  });
});

describe('Ids keep two shows apart: merges, matches and saved identities', () => {
  const GUID_A = '03667b69-8f08-5c0a-924e-5e28e2782cca';
  const GUID_B = '917393e3-1b1e-5cef-ace4-edaa54e1f810';
  const FEED_A = 'https://feeds.example.com/a.xml';
  const FEED_B = 'https://feeds.example.com/b.xml';
  const row = (feedUrl: string, extra: Partial<IdentifiedDirectoryPodcast> = {}): IdentifiedDirectoryPodcast => ({
    id: feedUrl,
    title: 'Show',
    author: '',
    artworkUrl: '',
    feedUrl,
    genres: [],
    ...extra,
  });
  const zapTo = (address: string): DirectoryPodcast['valueBlock'] => ({
    type: 'lightning',
    method: 'keysend',
    recipients: [{ name: 'Host', type: 'node', address, split: 100 }],
  });

  it('rows at other feeds never merge when their Apple ids differ; one feed is one row', () => {
    const reusedGuid = mergeDirectoryResults(
      [row(FEED_A, { itunesId: '101', podcastGuid: GUID_A })],
      [row(FEED_B, { itunesId: '202', podcastGuid: GUID_A })]
    );
    assert.deepEqual(reusedGuid.map((r) => r.feedUrl), [FEED_A, FEED_B]);
    const sharedFeed = mergeDirectoryResults(
      [row(FEED_A, { podcastGuid: GUID_A, itunesId: '101' })],
      [row('http://feeds.example.com/a.xml/', { podcastGuid: GUID_B, itunesId: '202' })]
    );
    assert.equal(sharedFeed.length, 1, 'one address is one row, whatever ids a directory lists');
    assert.equal(sharedFeed[0].podcastGuid, GUID_A, 'the first row\'s ids win');
    assert.equal(sharedFeed[0].itunesId, '101');
    // A row with one matching id and no conflicting one still merges.
    const oneShow = mergeDirectoryResults([row(FEED_A, { podcastGuid: GUID_A })], [row(FEED_B, { podcastGuid: GUID_A, itunesId: '101' })]);
    assert.equal(oneShow.length, 1);
    assert.equal(oneShow[0].itunesId, '101');
  });

  it('a third row joins the shown row its ids agree with, not the first key match', () => {
    const merged = mergeDirectoryResults(
      [row(FEED_A, { itunesId: '101', podcastGuid: GUID_A }), row(FEED_B, { itunesId: '202', podcastGuid: GUID_A })],
      [row('https://feeds.example.com/c.xml', { itunesId: '202', podcastGuid: GUID_A, author: 'From C' })]
    );
    assert.equal(merged.length, 2);
    assert.equal(merged[0].author, '');
    assert.equal(merged[1].author, 'From C');
  });

  it('copies a Zap recipient only from a duplicate of the same feed', () => {
    const otherFeed = mergeDirectoryResults(
      [row(FEED_A, { itunesId: '101' })],
      [row(FEED_B, { itunesId: '101', valueBlock: zapTo('other-show-node') })]
    );
    assert.equal(otherFeed.length, 1);
    assert.equal(otherFeed[0].valueBlock, undefined, 'another feed may be another show');
    const sameFeed = mergeDirectoryResults(
      [row(FEED_A, { itunesId: '101' })],
      [row('HTTPS://Feeds.Example.com/a.xml', { valueBlock: zapTo('same-show-node') })]
    );
    assert.equal(sameFeed[0].valueBlock?.recipients[0].address, 'same-show-node');
    // One address by the loose key (a trailing slash, another scheme) is the same feed.
    const slash = mergeDirectoryResults(
      [row('https://feeds.example.com/show')],
      [row('http://feeds.example.com/show/', { valueBlock: zapTo('slash-show-node') })]
    );
    assert.equal(slash.length, 1);
    assert.equal(slash[0].valueBlock?.recipients[0].address, 'slash-show-node');
    const own = mergeDirectoryResults(
      [row(FEED_A, { itunesId: '101', valueBlock: zapTo('own-node') })],
      [row(FEED_A, { valueBlock: zapTo('dup-node') })]
    );
    assert.equal(own[0].valueBlock?.recipients[0].address, 'own-node', 'the kept row\'s own wins');
  });

  it('a row whose GUID names one show and iTunes id another matches neither', () => {
    const library = [
      { id: 'pod_a', feedUrl: FEED_A },
      { id: 'pod_b', feedUrl: FEED_B },
    ];
    const index = buildSubscribedShowIndex(library, { pod_a: { podcastGuid: GUID_A }, pod_b: { itunesId: '202' } });
    const mixed = row('https://feeds.example.com/c.xml', { podcastGuid: GUID_A, itunesId: '202' });
    assert.equal(findSubscribedPodcastId(mixed, index), undefined);
    assert.equal(findSubscribedPodcastId({ ...mixed, itunesId: undefined }, index), 'pod_a');
    assert.equal(findSubscribedPodcastId({ ...mixed, podcastGuid: undefined }, index), 'pod_b');
    // Its own feed still names the subscription.
    assert.equal(findSubscribedPodcastId({ ...mixed, feedUrl: FEED_B }, index), 'pod_b');
  });

  it('a cross-host merge saves only the ids the subscribed row carried itself', () => {
    const subscribed = row(FEED_A, { itunesId: '101' });
    const [merged] = mergeDirectoryResults(
      [subscribed],
      [row('https://other-host.example.net/feed.xml', { itunesId: '101', podcastGuid: GUID_B })]
    );
    assert.equal(merged.podcastGuid, GUID_B, 'the row on screen shows the merged GUID');
    assert.deepEqual(directoryIdentityOf(merged), { itunesId: '101', alternateFeedUrls: [FEED_A] });
    // One host: the merged ids are kept.
    const [sameHost] = mergeDirectoryResults([subscribed], [row(FEED_B, { itunesId: '101', podcastGuid: GUID_B })]);
    assert.deepEqual(directoryIdentityOf(sameHost), {
      itunesId: '101',
      podcastGuid: GUID_B,
      alternateFeedUrls: [FEED_A, FEED_B],
    });
  });

  it('accepts only positive integer iTunes ids, when mapping, saving, reading and matching', () => {
    for (const junk of ['0', '01', 'abc', '42.5', '-7', '', '1234567890123', 0, -1, 4.2, null]) {
      assert.equal(itunesIdOf(junk), undefined, String(junk));
    }
    assert.equal(itunesIdOf(' 1528594034 '), '1528594034');
    assert.equal(itunesIdOf(1528594034), '1528594034');
    assert.equal(mapPodcastIndexFeedWithIdentity({ id: 1, url: FEED_A, itunesId: 0 })?.itunesId, undefined);
    assert.equal(mapITunesSearchItemWithIdentity({ collectionId: 0, feedUrl: FEED_A })?.itunesId, undefined);
    assert.deepEqual(directoryIdentityOf(row(FEED_A, { itunesId: '0' })), { alternateFeedUrls: [FEED_A] });
    assert.deepEqual(parseStoredDirectoryIdentities({ pod_a: { itunesId: '01', podcastGuid: GUID_A } }), {
      pod_a: { podcastGuid: GUID_A },
    });
    // Two shows with junk ids are not one show.
    const index = buildSubscribedShowIndex([{ id: 'pod_a', feedUrl: FEED_A }], { pod_a: { itunesId: '0' } });
    assert.equal(findSubscribedPodcastId(row(FEED_B, { itunesId: '0' }), index), undefined);
    assert.equal(mergeDirectoryResults([row(FEED_A, { itunesId: '0' })], [row(FEED_B, { itunesId: '0' })]).length, 2);
  });

  it('chart rows keep the Podcast Index GUID', () => {
    const pi = mapPodcastIndexFeedWithIdentity({ id: 7, itunesId: 500, url: FEED_A, podcastGuid: GUID_A });
    assert.ok(pi);
    const [row500] = buildRankedChart([{ itunesId: '500' }], new Map([['500', pi]]), new Map(), 10);
    assert.equal(row500.podcastGuid, GUID_A);
    assert.equal(row500.itunesId, '500');
    const index = buildSubscribedShowIndex([{ id: 'pod_a', feedUrl: 'https://moved.example.com/a.xml' }], {
      pod_a: { podcastGuid: GUID_A },
    });
    assert.equal(findSubscribedPodcastId(row500, index), 'pod_a');
  });

  it('reads a long saved feed list only up to its bound', () => {
    const junk = Array.from({ length: 200 }, () => 'not a url');
    const loaded = parseStoredDirectoryIdentities({ pod_a: { itunesId: '1', alternateFeedUrls: [...junk, FEED_A] } });
    assert.deepEqual(loaded, { pod_a: { itunesId: '1' } }, 'a feed past the bound is never read');
  });

  it('keeps every saved identity until the library is installed, and drops forgotten shows', () => {
    const saved = { pod_a: { itunesId: '1' }, pod_b: { itunesId: '2' } };
    assert.deepEqual(parseStoredDirectoryIdentities(saved), saved, 'no library yet: nothing is pruned');
    assert.deepEqual(parseStoredDirectoryIdentities(saved, new Set(['pod_b'])), { pod_b: { itunesId: '2' } });
    const merged = mergeDirectoryIdentities(saved, { pod_c: { itunesId: '3' } }, { forgotten: new Set(['pod_a']) });
    assert.deepEqual(merged, { pod_b: { itunesId: '2' }, pod_c: { itunesId: '3' } });
    // A show forgotten then added again keeps this session's identity.
    const readded = mergeDirectoryIdentities(saved, { pod_a: { itunesId: '9' } }, { forgotten: new Set(['pod_a']) });
    assert.equal(readded.pod_a.itunesId, '9');
  });
  it('a shared GUID never marks a show with another Apple id as added', () => {
    const library = [{ id: 'pod_a', feedUrl: FEED_A }];
    const index = buildSubscribedShowIndex(library, { pod_a: { itunesId: '101', podcastGuid: GUID_A } });
    const showB = row(FEED_B, { itunesId: '202', podcastGuid: GUID_A });
    assert.equal(findSubscribedPodcastId(showB, index), undefined);
    const showAElsewhere = row('https://mirror.example.com/a.xml', { itunesId: '101', podcastGuid: GUID_A });
    assert.equal(findSubscribedPodcastId(showAElsewhere, index), 'pod_a');
  });

  it('a shared Apple id marks a show as added, whatever GUIDs directories list', () => {
    const index = buildSubscribedShowIndex([{ id: 'pod_a', feedUrl: FEED_A }], {
      pod_a: { itunesId: '101', podcastGuid: GUID_A },
    });
    assert.equal(findSubscribedPodcastId(row(FEED_B, { itunesId: '101', podcastGuid: GUID_B }), index), 'pod_a');
  });

  it('an id two shows share names neither, whatever the library order', () => {
    const shows = [
      { id: 'pod_a', feedUrl: FEED_A },
      { id: 'pod_b', feedUrl: FEED_B },
    ];
    const saved = { pod_a: { itunesId: '101' }, pod_b: { itunesId: '101' } };
    const probe = row('https://feeds.example.com/c.xml', { itunesId: '101' });
    for (const library of [shows, [...shows].reverse()]) {
      const index = buildSubscribedShowIndex(library, saved);
      assert.equal(index.strongIds.get('itunes:101')?.length, 2, 'the collision is recorded');
      assert.equal(findSubscribedPodcastId(probe, index), undefined);
    }
    // Its own feed still names the subscription.
    assert.equal(findSubscribedPodcastId({ ...probe, feedUrl: FEED_B }, buildSubscribedShowIndex(shows, saved)), 'pod_b');
  });

  it('an alias matches only a row with no ids, or one that shares an id with the show', () => {
    const alias = 'https://feeds.example.com/alias.xml';
    const guidOnly = buildSubscribedShowIndex([{ id: 'pod_a', feedUrl: FEED_A }], {
      pod_a: { podcastGuid: GUID_A, alternateFeedUrls: [alias] },
    });
    assert.equal(findSubscribedPodcastId(row(alias, { itunesId: '101' }), guidOnly), undefined, 'Apple id vs GUID');
    assert.equal(findSubscribedPodcastId(row(alias), guidOnly), 'pod_a', 'no ids: the alias still matches');
    const both = buildSubscribedShowIndex([{ id: 'pod_a', feedUrl: FEED_A }], {
      pod_a: { itunesId: '101', alternateFeedUrls: [alias] },
    });
    assert.equal(findSubscribedPodcastId(row(alias, { podcastGuid: GUID_B }), both), undefined);
    assert.equal(findSubscribedPodcastId(row(alias, { itunesId: '101', podcastGuid: GUID_B }), both), 'pod_a');
    // An alias two shows saved names neither.
    const shared = buildSubscribedShowIndex(
      [
        { id: 'pod_a', feedUrl: FEED_A },
        { id: 'pod_b', feedUrl: FEED_B },
      ],
      { pod_a: { alternateFeedUrls: [alias] }, pod_b: { alternateFeedUrls: [alias] } }
    );
    assert.equal(findSubscribedPodcastId(row(alias), shared), undefined);
  });

  it('a moved show\'s old address stops being its alias', () => {
    const OLD = 'http://feeds.example.com/old.xml';
    const identities = { pod_a: { itunesId: '101', alternateFeedUrls: ['https://feeds.example.com/old.xml', FEED_B] } };
    const moved = identitiesAfterFeedMove(identities, 'pod_a', OLD);
    assert.deepEqual(moved, { pod_a: { itunesId: '101', alternateFeedUrls: [FEED_B] } });
    assert.deepEqual(identitiesAfterFeedMove({ pod_a: { alternateFeedUrls: [OLD] } }, 'pod_a', OLD), { pod_a: {} });
    assert.equal(identitiesAfterFeedMove(identities, 'pod_a', FEED_A), identities, 'no such alias: unchanged');
    assert.equal(identitiesAfterFeedMove(identities, 'pod_x', OLD), identities);
    // A new show at the old address then reads "+ Add".
    const library = [{ id: 'pod_a', feedUrl: 'https://new-host.example.com/a.xml' }];
    const newShow = row('https://feeds.example.com/old.xml');
    assert.equal(findSubscribedPodcastId(newShow, buildSubscribedShowIndex(library, identities)), 'pod_a');
    assert.equal(findSubscribedPodcastId(newShow, buildSubscribedShowIndex(library, moved)), undefined);
  });

  it('a chart row never takes a Podcast Index feed that names another Apple id', () => {
    const wrong = mapPodcastIndexFeedWithIdentity({ id: 7, itunesId: 202, url: FEED_A, podcastGuid: GUID_A });
    const apple = mapITunesSearchItem({ collectionId: 101, collectionName: 'Apple Show', feedUrl: FEED_B });
    assert.ok(wrong && apple);
    const [chartRow] = buildRankedChart([{ itunesId: '101' }], new Map([['101', wrong]]), new Map([['101', apple]]), 10);
    assert.equal(chartRow.feedUrl, FEED_B, 'the plain chart row');
    assert.equal(chartRow.itunesId, '101');
    assert.equal(chartRow.podcastGuid, undefined);
    assert.equal(chartRow.title, 'Apple Show');
    assert.deepEqual(buildRankedChart([{ itunesId: '101' }], new Map([['101', wrong]]), new Map(), 10), []);
  });

  it('a chart row records the ids each source carried when Podcast Index has no Apple id', () => {
    const pi = mapPodcastIndexFeedWithIdentity({ id: 7, url: FEED_A, podcastGuid: GUID_A });
    const apple = mapITunesSearchItem({ collectionId: 101, feedUrl: 'https://other-host.example.net/feed.xml' });
    assert.ok(pi && apple);
    const [chartRow] = buildRankedChart([{ itunesId: '101' }], new Map([['101', pi]]), new Map([['101', apple]]), 10);
    assert.equal(chartRow.itunesId, '101');
    assert.deepEqual(chartRow.ownIds, { podcastGuid: GUID_A });
    // Across hosts only what the subscribed feed carried itself is saved.
    assert.deepEqual(directoryIdentityOf(chartRow), { podcastGuid: GUID_A, alternateFeedUrls: [FEED_A] });
  });

  it('reads at most the newest saved identities', () => {
    const raw = Object.fromEntries(
      Array.from({ length: MAX_STORED_IDENTITIES + 2 }, (_, i) => [`pod_${i}`, { itunesId: String(i + 1) }])
    );
    assert.equal(exceedsStoredIdentityLimit(raw), true);
    const loaded = parseStoredDirectoryIdentities(raw);
    assert.equal(Object.keys(loaded).length, MAX_STORED_IDENTITIES);
    assert.equal(loaded.pod_0, undefined, 'the oldest entries go');
    assert.ok(loaded[`pod_${MAX_STORED_IDENTITIES + 1}`]);
    assert.equal(exceedsStoredIdentityLimit({ pod_a: {} }), false);
    assert.equal(exceedsStoredIdentityLimit('not a map'), false);
  });
  it('ids that point to two shows match neither, before any agreement check', () => {
    const library = [
      { id: 'pod_a', feedUrl: FEED_A },
      { id: 'pod_b', feedUrl: FEED_B },
    ];
    // A's saved Apple id disagrees with the row, so A alone would be filtered out and B win.
    const index = buildSubscribedShowIndex(library, {
      pod_a: { podcastGuid: GUID_A, itunesId: '101' },
      pod_b: { itunesId: '202' },
    });
    const conflicting = row('https://feeds.example.com/c.xml', { podcastGuid: GUID_A, itunesId: '202' });
    assert.equal(findSubscribedPodcastId(conflicting, index), undefined);
  });

  it('the row\'s own feed is the subscription, whatever ids a directory lists', () => {
    const index = buildSubscribedShowIndex([{ id: 'pod_show', feedUrl: 'https://feeds.example.com/show' }], {
      pod_show: { itunesId: '101', podcastGuid: GUID_A },
    });
    const variants = [
      'https://feeds.example.com/show',
      'http://feeds.example.com/show',
      'https://feeds.example.com/show/',
      'https://feeds.example.com/show#latest',
      'HTTP://Feeds.Example.com/show/',
    ];
    for (const feedUrl of variants) {
      const stale = row(feedUrl, { itunesId: '202', podcastGuid: GUID_B });
      assert.equal(findSubscribedPodcastId(stale, index), 'pod_show', `${feedUrl}: Add would subscribe it again`);
    }
    // Every other path still needs agreeing ids.
    const elsewhere = row('https://feeds.example.com/other', { itunesId: '202', podcastGuid: GUID_A });
    assert.equal(findSubscribedPodcastId(elsewhere, index), undefined);
  });

  it('only Apple ids say two shows differ; a GUID only matches', () => {
    const OTHER_HOST = 'https://cdn.example.net/a.xml';
    // A generated GUID and a real one with the same Apple id: one show.
    const generated = mergeDirectoryResults(
      [row(FEED_A, { itunesId: '101', podcastGuid: GUID_A })],
      [row(OTHER_HOST, { itunesId: '101', podcastGuid: GUID_B })]
    );
    assert.equal(generated.length, 1);
    assert.deepEqual(generated[0].alternateFeedUrls, [OTHER_HOST]);
    // A GUID derived from another spelling of the feed (host case) is no conflict.
    const library = [{ id: 'pod_a', feedUrl: FEED_A }];
    const index = buildSubscribedShowIndex(library, {
      pod_a: { itunesId: '101', podcastGuid: podcastGuidForFeedUrl(FEED_A), alternateFeedUrls: [FEED_A] },
    });
    const spelled = row(OTHER_HOST, { itunesId: '101', podcastGuid: podcastGuidForFeedUrl('https://Feeds.Example.com/a.xml') });
    assert.equal(findSubscribedPodcastId(spelled, index), 'pod_a');
    // A shared GUID with different Apple ids still names two shows.
    const reused = mergeDirectoryResults(
      [row(FEED_A, { itunesId: '101', podcastGuid: GUID_A })],
      [row(OTHER_HOST, { itunesId: '202', podcastGuid: GUID_A })]
    );
    assert.equal(reused.length, 2);
  });

  it('a row at a saved alias that carries only that address\'s derived GUID reads as Added', () => {
    const ALIAS = 'https://cdn.example.net/a.xml';
    const index = buildSubscribedShowIndex([{ id: 'pod_a', feedUrl: FEED_A }], {
      pod_a: { itunesId: '101', alternateFeedUrls: [FEED_A, ALIAS] },
    });
    assert.equal(findSubscribedPodcastId(row(ALIAS, { podcastGuid: podcastGuidForFeedUrl(ALIAS) }), index), 'pod_a');
  });

  it('a row\'s own Apple id, confirmed later at its feed, beats one borrowed from another feed', () => {
    const OTHER_HOST = 'https://cdn.example.net/a.xml';
    const merged = mergeDirectoryResults(
      [row(FEED_A, { podcastGuid: GUID_A })],
      [row(OTHER_HOST, { podcastGuid: GUID_A, itunesId: '202' }), row('http://feeds.example.com/a.xml', { itunesId: '101' })]
    );
    assert.equal(merged.length, 1);
    assert.equal(merged[0].itunesId, '101');
    assert.deepEqual(merged[0].ownIds, { itunesId: '101', podcastGuid: GUID_A });
    assert.equal(directoryIdentityOf(merged[0]).itunesId, '101', 'the saved identity names the show by its own id');
    // A listing that carries 101 at another address then reads as Added.
    const index = buildSubscribedShowIndex([{ id: 'pod_a', feedUrl: FEED_A }], { pod_a: directoryIdentityOf(merged[0]) });
    assert.equal(findSubscribedPodcastId(row('https://mirror.example.org/a.xml', { itunesId: '101' }), index), 'pod_a');
  });

  it('a merged row\'s other feeds join a list merged again with a third directory', () => {
    const OTHER_HOST = 'https://cdn.example.net/a.xml';
    const podcastIndex = [row(FEED_A, { itunesId: '101', podcastGuid: GUID_A })];
    const apple = [row(OTHER_HOST, { itunesId: '101' })];
    const fyyd = [row(OTHER_HOST, { author: 'From fyyd' })];
    const once = mergeDirectoryResults(podcastIndex, apple);
    const twice = mergeDirectoryResults(once, fyyd);
    assert.equal(twice.length, 1, 'no second row for one show');
    assert.equal(twice[0].feedUrl, FEED_A);
    assert.equal(twice[0].author, 'From fyyd');
  });

  it('a duplicate at the kept row\'s own feed adds its ids to the row\'s own', () => {
    const OTHER_HOST = 'https://cdn.example.net/a.xml';
    const merged = mergeDirectoryResults(
      [row(FEED_A, { podcastGuid: GUID_A })],
      [row('https://feeds.example.com/a.xml/', { itunesId: '101' }), row(OTHER_HOST, { itunesId: '101' })]
    );
    assert.equal(merged.length, 1);
    assert.deepEqual(merged[0].ownIds, { itunesId: '101', podcastGuid: GUID_A });
    // The cross-host identity keeps the Apple id the subscribed feed confirmed.
    assert.deepEqual(directoryIdentityOf(merged[0]), { itunesId: '101', podcastGuid: GUID_A, alternateFeedUrls: [FEED_A] });
    // A duplicate at another feed fills gaps, but its ids are not the row's own.
    const crossHost = mergeDirectoryResults(
      [row(FEED_A, { podcastGuid: GUID_A })],
      [row(OTHER_HOST, { itunesId: '101', podcastGuid: GUID_A })]
    );
    assert.equal(crossHost.length, 1);
    assert.equal(crossHost[0].itunesId, '101');
    assert.deepEqual(crossHost[0].ownIds, { itunesId: undefined, podcastGuid: GUID_A });
  });

  it('a feed move also drops a GUID derived from the old address, and keeps a real one', () => {
    const OLD = 'https://feeds.example.com/old.xml';
    const derived = podcastGuidForFeedUrl(OLD);
    const withDerived = { pod_a: { podcastGuid: derived, itunesId: '101', alternateFeedUrls: [OLD] } };
    assert.deepEqual(identitiesAfterFeedMove(withDerived, 'pod_a', OLD), { pod_a: { itunesId: '101' } });
    const withReal = { pod_a: { podcastGuid: GUID_A, alternateFeedUrls: [OLD, FEED_B] } };
    assert.deepEqual(identitiesAfterFeedMove(withReal, 'pod_a', OLD), {
      pod_a: { podcastGuid: GUID_A, alternateFeedUrls: [FEED_B] },
    });
    // A new show at the old address, carrying that derived GUID, then reads "+ Add".
    const library = [{ id: 'pod_a', feedUrl: 'https://new-host.example.com/a.xml' }];
    const newShow = row(OLD, { podcastGuid: derived });
    assert.equal(findSubscribedPodcastId(newShow, buildSubscribedShowIndex(library, withDerived)), 'pod_a');
    const moved = identitiesAfterFeedMove(withDerived, 'pod_a', OLD);
    assert.equal(findSubscribedPodcastId(newShow, buildSubscribedShowIndex(library, moved)), undefined);
  });

  it('rows at one feed address always merge, and the first row\'s recipients win', () => {
    const OTHER = 'https://feeds.example.com/other.xml';
    const sameFeed = mergeDirectoryResults(
      [row(FEED_A, { itunesId: '101', valueBlock: zapTo('x-node') })],
      [row(FEED_A, { itunesId: '202', valueBlock: zapTo('y-node') })]
    );
    assert.equal(sameFeed.length, 1);
    assert.equal(sameFeed[0].valueBlock?.recipients[0].address, 'x-node');
    // An alternate feed counts as the row's feed too.
    const viaAlternate = mergeDirectoryResults(
      [row(FEED_A, { itunesId: '101', valueBlock: zapTo('x-node') })],
      [row(OTHER, { itunesId: '101', valueBlock: zapTo('x-node') }), row(OTHER, { itunesId: '202', valueBlock: zapTo('y-node') })]
    );
    assert.equal(viaAlternate.length, 1);
    assert.equal(viaAlternate[0].valueBlock?.recipients[0].address, 'x-node');
    // The Video filter keeps the merged row, and with it the first row's recipient.
    const video = mergeDirectoryResults(
      [row(FEED_A, { itunesId: '101', valueBlock: zapTo('x-node') })],
      [row(FEED_A, { itunesId: '202', hasVideo: true, valueBlock: zapTo('y-node') })]
    ).filter((r) => r.hasVideo);
    assert.equal(video.length, 1);
    assert.equal(video[0].valueBlock?.recipients[0].address, 'x-node');
  });

  it('a value block lookup answered with another feed is not taken, and not cached as a miss', async () => {
    clearV4vLookupCache();
    const asked = 'https://feeds.example.com/asked.xml';
    const NODE = '037d284d2d7e6cec7623adbe600450a73b42fb90800989f05a862464b05408df39';
    const t0 = 1_700_000_000_000;
    const value = {
      model: { type: 'lightning', method: 'keysend' },
      destinations: [{ name: 'Host', type: 'node', address: NODE, split: 100 }],
    };
    let calls = 0;
    const answerWith = (url: string) =>
      (async () => {
        calls += 1;
        return json({ available: true, feed: { id: 9, title: 'Show', url, value } });
      }) as typeof fetch;
    await withFetch(answerWith('https://feeds.example.com/other.xml'), async () => {
      const res = await lookupPodcastIndexValueBlockDetailed(asked, { nowMs: t0 });
      assert.equal(res.valueBlock, undefined);
      assert.equal(res.authoritative, false, 'no definitive answer for this feed');
      assert.equal(isV4vLookupNegativelyCached(asked, t0 + 1_000), false);
      const again = await lookupPodcastIndexValueBlockDetailed(asked, { nowMs: t0 + 1_000 });
      assert.equal(again.fromCache, false);
      assert.equal(calls, 2, 'the next lookup asks again');
    });
    for (const sameFeed of ['HTTPS://Feeds.Example.com/asked.xml', 'http://feeds.example.com/asked.xml/']) {
      clearV4vLookupCache();
      await withFetch(answerWith(sameFeed), async () => {
        const res = await lookupPodcastIndexValueBlockDetailed(asked, { nowMs: t0 });
        assert.equal(res.valueBlock?.recipients[0].address, NODE, `${sameFeed}: the same feed by the subscription rule`);
        assert.equal(res.authoritative, true);
      });
    }
    clearV4vLookupCache();
  });

  it('a damaged saved map is a failed read, never an empty one', () => {
    assert.equal(readSavedIdentitiesJson(undefined), undefined, 'nothing saved yet');
    assert.equal(readSavedIdentitiesJson(null), undefined);
    assert.deepEqual(readSavedIdentitiesJson('{"pod_a":{"itunesId":"101"}}'), { pod_a: { itunesId: '101' } });
    for (const damaged of ['{"pod_a":{"itunesId":"101"},"pod_b":', '', 'not json']) {
      assert.throws(() => readSavedIdentitiesJson(damaged), SyntaxError, JSON.stringify(damaged));
    }
  });
});

describe('Podcast Index direct search keeps each show\'s ids', () => {
  it('maps the iTunes id and a real GUID, and drops a placeholder GUID', async () => {
    const answer = {
      feeds: [
        { id: 1026613, title: 'Hard Fork', url: 'https://feeds.simplecast.com/l2i9YnTd', itunesId: 1528594034, podcastGuid: '03667B69-8F08-5C0A-924E-5E28E2782CCA' },
        { id: 7, title: 'Placeholder', url: 'https://feeds.example.com/p.xml', itunesId: null, podcastGuid: 'unknown' },
      ],
    };
    const stub = (async () => new Response(JSON.stringify(answer), { status: 200 })) as typeof fetch;
    await withFetch(stub, async () => {
      const [hardFork, placeholder] = await searchPodcastIndex('hard fork', CREDS);
      assert.equal(hardFork.itunesId, '1528594034');
      assert.equal(hardFork.podcastGuid, '03667b69-8f08-5c0a-924e-5e28e2782cca');
      assert.equal(placeholder.itunesId, undefined);
      assert.equal(placeholder.podcastGuid, undefined);
    });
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

it('search results handle the first tap with the keyboard up and dismiss it on drag, preview or navigation', () => {
  const add = fs.readFileSync(path.resolve(__dirname, '../../../src/app/(tabs)/add.tsx'), 'utf8');
  const lists = add.match(/<FlatList\b[^>]*?data=\{results\}[^>]*?>/g) ?? [];
  assert.equal(lists.length, 1, 'search and charts share the results list');
  assert.match(lists[0], /keyboardShouldPersistTaps="handled"/);
  assert.match(lists[0], /keyboardDismissMode="on-drag"/);
  assert.match(add, /onPreview=\{openPreview\}/);
  assert.match(add, /onPress=\{\(\) => onPreview\(item\)\}/);
  assert.match(add, /const openPreview = [^{]*\{\s*Keyboard\.dismiss\(\);/);
  assert.match(add, /if \(target.kind === 'podcast'\) \{\s*Keyboard\.dismiss\(\);\s*router\.push\(/);
  assert.match(add, /setPreviewHandoff\(item, target.feedUrl\);\s*router\.push\(previewRoute\(target.feedUrl\)\)/);
  assert.doesNotMatch(add, /navigatingShowIdRef/, 'GLM F2: lock only in-flight subscribe, never throttle re-opening an added show');
});

it('item 11 (Carbon F2): search uses a synchronous in-flight lock matching alternate feed URLs and strong show IDs', () => {
  const base: IdentifiedDirectoryPodcast = {
    id: 'dir-1',
    title: 'Show',
    author: 'Host',
    artworkUrl: '',
    genres: [],
    feedUrl: 'https://feeds.example.com/show.xml',
    itunesId: '123456',
    podcastGuid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    alternateFeedUrls: ['https://old.example.com/show.xml'],
  };
  assert.equal(
    directoryRowsMatchShow(base, { ...base, feedUrl: 'http://feeds.example.com/show.xml/', itunesId: undefined, podcastGuid: undefined, alternateFeedUrls: undefined }),
    true,
    'matches scheme-less normalized feed URL'
  );
  assert.equal(
    directoryRowsMatchShow(base, { ...base, feedUrl: 'https://old.example.com/show.xml', itunesId: undefined, podcastGuid: undefined, alternateFeedUrls: undefined }),
    true,
    'matches alternate feed URL'
  );
  assert.equal(
    directoryRowsMatchShow(base, { ...base, feedUrl: 'https://moved.example.com/rss.xml', podcastGuid: undefined, alternateFeedUrls: undefined }),
    true,
    'matches strong itunesId across moved feed URLs'
  );
  assert.equal(
    directoryRowsMatchShow(base, { ...base, feedUrl: 'https://moved.example.com/rss.xml', itunesId: '999999', alternateFeedUrls: undefined }),
    false,
    'conflicting Apple IDs never match'
  );

  const add = fs.readFileSync(path.resolve(__dirname, '../../../src/app/(tabs)/add.tsx'), 'utf8');
  const lockPos = add.indexOf('inFlightDirectoryOpsRef.current.some((active) => directoryRowsMatchShow(active, item))');
  const setPos = add.indexOf('inFlightDirectoryOpsRef.current = [...inFlightDirectoryOpsRef.current, item]');
  const awaitPos = add.indexOf('await ', add.indexOf('const handleSubscribeDirectory ='));
  assert.ok(add.startsWith('await resolvePreviewTarget(item, usePineStore.getState)', awaitPos));
  assert.ok(lockPos > 0 && setPos > lockPos && awaitPos > setPos, 'synchronous lock is checked and acquired before first await');
});

describe('Show preview', () => {
  const row: IdentifiedDirectoryPodcast = {
    id: 'chart', feedUrl: 'https://example.org/rss', title: 'Radio', author: 'Host',
    genres: ['Arts'], artworkUrl: 'https://example.org/image', itunesId: '12345',
  };
  const hidden = { ...row, id: 'local', feedUrl: 'https://other.org/rss', notSubscribed: true,
    title: 'Saved', categories: ['Music'], description: 'Description' } as unknown as Podcast;
  const first = { id: 'one', podcastId: hidden.id, pubDate: 2, chapters: [] } as unknown as Episode;
  const second = { id: 'two', podcastId: hidden.id, pubDate: 0, addedAt: 3 } as Episode;
  const saved = { ...first, positionMs: 1234, downloadStatus: 'downloaded' as const };
  it('round trips signed URLs through both Router decoding passes', () => {
    const feedUrl = 'https://example.org/a%2Fb?token=x%26y%23a%25~p';
    const route = showRoute({ ...hidden, feedUrl });
    assert.ok(typeof route !== 'string');
    const query = new URLSearchParams(route.params).toString();
    const local = decodeURIComponent(new URLSearchParams(query).get('feedUrl')!);
    assert.equal(previewFeedUrl(local), feedUrl);
  });

  it('uses fresh enclosure URLs and stored listener state together', () => {
    const ep = previewEpisodes([{ ...first, mediaUrl: 'new', chapters: [] }],
      new Map([[first.id, { ...saved, mediaUrl: 'old', chapters: [] }]]))[0];
    assert.equal(ep.mediaUrl, 'new');
    assert.equal(ep.positionMs, saved.positionMs);
  });

  it('waits for directory identities before choosing a preview and uses current parse options', async () => {
    let directoryIdentities = {};
    const read = () => ({
      podcasts: [hidden], directoryIdentities,
      ensureDirectoryIdentitiesLoaded: async () => {
        directoryIdentities = { local: { itunesId: row.itunesId } };
        return true;
      },
    });
    assert.deepEqual(await resolvePreviewTarget(row, read), { kind: 'preview', feedUrl: hidden.feedUrl });
    const add = fs.readFileSync(path.join(process.cwd(), 'src/app/(tabs)/add.tsx'), 'utf8');
    const preview = fs.readFileSync(path.join(process.cwd(), 'src/app/show/preview.tsx'), 'utf8');
    assert.match(add, /const openPreview = [\s\S]*?await resolvePreviewTarget\(item, usePineStore.getState\)/);
    assert.match(preview, /savedFeedParseOptions\(.*episodes\)/);
  });

  it('final preview – even a directory handoff requires a public host', () => {
    assert.equal(canLoadPreviewFeed('https://machine.local/rss', true), false);
    assert.equal(canLoadPreviewFeed('http://127.0.0.1/rss', true), false);
  });

  it('rejects external non-public feed addresses before loading previews', () => {
    for (const feed of ['https://127.0.0.1/rss', 'http://example.org/rss', 'https://host.local/rss', 'bad']) {
      assert.equal(canLoadPreviewFeed(feed, false), false);
    }
    assert.equal(canLoadPreviewFeed('https://example.org/rss', false), true);
    assert.equal(canLoadPreviewFeed('http://example.org/rss', true), true);
    const preview = fs.readFileSync(path.join(process.cwd(), 'src/app/show/preview.tsx'), 'utf8');
    assert.match(preview, /if \(!canLoadPreviewFeed\(/);
  });

  it('named breakdowns skip hidden shows while storage totals include them', () => {
    const stats = fs.readFileSync(path.join(process.cwd(), 'src/app/settings/stats.tsx'), 'utf8');
    const storage = fs.readFileSync(path.join(process.cwd(), 'src/app/storage.tsx'), 'utf8');
    assert.match(stats, /selectPodcastsById\(podcasts\)/);
    assert.match(stats, /visibleListeningStats\(stats, episodes, allPodcasts\)/);
    assert.match(storage, /totalBytes \+= sz;\s*if \(podcastsById\[ep.podcastId\]\?\.notSubscribed\) continue;/);
  });

  it('uses the subscription first, then the hidden feed identity, then the directory address', () => {
    const match = hiddenFeedLookup([hidden], { local: { itunesId: row.itunesId } });
    assert.deepEqual(previewTarget(row, buildSubscribedShowIndex([row]), match), { kind: 'podcast', id: row.id });
    assert.deepEqual(previewTarget(row, buildSubscribedShowIndex([]), match), { kind: 'preview', feedUrl: hidden.feedUrl });
    assert.deepEqual(previewTarget(row, buildSubscribedShowIndex([]), () => undefined), { kind: 'preview', feedUrl: row.feedUrl });
  });

  it('opens the preview from a saved episode until the show is added', () => {
    assert.deepEqual(showRoute(hidden), { pathname: '/show/preview', params: { feedUrl: hidden.feedUrl } });
    assert.equal(showRoute({ ...hidden, notSubscribed: false }), '/podcast/local');
  });

  it('sorts newest first, preferring saved progress and downloads', () => {
    const episodes = previewEpisodes([first, second], new Map([[first.id, saved]]));
    assert.equal(episodes[0], second);
    assert.equal(episodes[1].positionMs, saved.positionMs);
    assert.equal(episodes[1].downloadStatus, saved.downloadStatus);
  });

  it('keeps the saved header and only its episodes on failure, then replaces the list on success', () => {
    const local = [saved, { ...second, podcastId: 'other' }];
    const fallback = previewContent(undefined, hidden, local);
    assert.equal(fallback?.podcast.title, 'Saved');
    assert.deepEqual(fallback?.episodes, [saved]);
    assert.equal(previewContent(undefined, undefined, local), undefined);
    const live = { podcast: { ...hidden, title: 'Live' }, episodes: [first, second] };
    assert.deepEqual(previewContent(live, hidden, local)?.episodes.map(e => e.id), [second.id, saved.id]);
    assert.equal(previewContent(live, hidden, local)?.podcast.title, 'Live');
  });

  it('uses the saved header offline and keeps directory artwork if the live feed has none', () => {
    assert.equal(previewHeader(row, undefined, false), row);
    const offline = previewContent(undefined, hidden, [saved]);
    assert.equal(previewHeader(row, offline, false)?.title, hidden.title);
    assert.equal(previewHeader(row, offline, false)?.episodeCount, undefined);
    const podcast = { ...hidden, artworkUrl: '' };
    const live = previewContent({ podcast, episodes: [first, second] }, undefined, [], row);
    assert.equal(live?.podcast.artworkUrl, row.artworkUrl);
    assert.equal(previewHeader(row, live, true)?.episodeCount, 2);
    assert.equal(podcast.artworkUrl, '');
  });

  it('hands a row over once by normalized URL and keeps the newest twenty', () => {
    setPreviewHandoff(row);
    assert.equal(takePreviewHandoff('https://EXAMPLE.ORG/rss'), row);
    assert.equal(takePreviewHandoff(row.feedUrl), undefined);
    const key = (i: number) => row.feedUrl + i;
    for (let i = 0; i < 21; i++) setPreviewHandoff({ ...row, feedUrl: key(i) });
    assert.equal(takePreviewHandoff(key(0)), undefined);
    for (let i = 1; i < 21; i++) assert.equal(takePreviewHandoff(key(i))?.feedUrl, key(i));
  });
});

it('a second result tap cannot stack another preview before Add regains focus', () => {
  const add = fs.readFileSync(path.resolve(__dirname, '../../../src/app/(tabs)/add.tsx'), 'utf8');
  const open = add.slice(add.indexOf('const openPreview ='), add.indexOf('const handleSubscribeManual'));
  const lock = open.indexOf('if (openingPreview.current) return;');
  const acquire = open.indexOf('openingPreview.current = true');
  assert.ok(lock >= 0 && acquire > lock && acquire < open.indexOf('await resolvePreviewTarget'));
  assert.match(add, /useFocusEffect[\s\S]*?openingPreview\.current = false/);
  assert.match(open, /catch[\s\S]*openingPreview\.current = false/);
});

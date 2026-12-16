import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_PODCAST_SETTINGS, Episode, Podcast } from '../../models/types';
import { classifyFeedPrivacy, classifyFeedShape } from '../discovery/feedPrivacy';
import {
  isListedFeedAddress,
  listedFeedAddress,
  onListedFeedsChange,
  setListedFeedAddresses,
} from '../discovery/listedFeeds';
import {
  applyListingAnswer,
  FeedListings,
  isListingDue,
  LISTED_RECHECK_MS,
  listedAddressesOf,
  listingCandidates,
  listingHash,
  MAX_UNLISTED_RECORDS,
  parseStoredFeedListings,
  readListingAnswers,
  UNLISTED_RECHECK_MS,
} from '../discovery/feedListing';
import { createFeedListingService, LISTING_BATCH_SIZE, LISTING_RETRY_MS } from '../discovery/feedListingService';
import { askFeedListings } from '../discovery/directoryService';
import {
  computeEpisodeKey,
  computePrivateEpisodeKey,
  computePrivateSourceHash,
  EpisodeNote,
  isPrivateEpisodeForNotes,
  ArchivedEpisodeItem,
  LookupNoteResponse,
  QueueNoteRequestPayload,
  QueueNoteResponse,
  sha256Hex,
} from '../notes/notesModel';
import { alternateKeyedNote, archiveStoreIdentity, queueNoteKeys } from '../notes/captureKeys';
import { runCaptureServerStep } from '../notes/captureServerStep';
import { captureEpisodeKey, findArchivedCopy } from '../notes/archiveIdentity';
import { archiveLibrary } from '../notes/archiveLibrary';
import { recapturedNote } from '../notes/storedNoteCapture';
import { planAdTimesAsk } from '../notes/adTimesAsk';
import { canRequestVideoAlignment } from '../playback/videoAlignClient';
import { shareableFeedUrl } from '../utils/shareUrls';

// Big public shows whose feed ids look like tokens (all four listed by Podcast Index at exactly
// these addresses, 2026-12-16).
const DIARY_OF_A_CEO = 'https://rss2.flightcast.com/xmsftuzjjykcmqwolaqn6mdn';
const MEIDASTOUCH = 'https://rss.amperwave.net/v2/feed/audacynetwork/16aa3c6bf526fae9db63070c73cad09f';
const FORTY_EIGHT_HOURS = 'https://rss.amperwave.net/v2/feed/audacynetwork/496099a4061493caac75b71a6c26b8fb';
const THE_TOAST = 'https://feeds.megaphone.fm/DEARMEDIALLC7892434789';
const LISTED_SHOWS = [DIARY_OF_A_CEO, MEIDASTOUCH, FORTY_EIGHT_HOURS, THE_TOAST];
// A subscriber feed: a token in its path, listed by no directory.
const MEMBER_FEED = 'https://feeds.example.com/members/9f86d081884c7d659a2feaa0c55ad015';
const DAY_MS = 86_400_000;
const NOW = 1_900_000_000_000;
const GUID = 'ep-guid-1';
const MEDIA_URL = 'https://cdn.example.com/ep-1.mp3';

// [as given, listing address]: the server's `listingAddress` gives the same for each row
// (notes-server/feedDirectoryList.test.mjs, LISTING_ADDRESS_ROWS).
const LISTING_ADDRESS_ROWS: [string, string][] = [
  [DIARY_OF_A_CEO, DIARY_OF_A_CEO],
  ['HTTPS://RSS2.Flightcast.COM/xmsftuzjjykcmqwolaqn6mdn/', DIARY_OF_A_CEO],
  ['  https://rss2.flightcast.com:443/xmsftuzjjykcmqwolaqn6mdn#latest ', DIARY_OF_A_CEO],
  ['http://feeds.example.com:80/show', 'http://feeds.example.com/show'],
  ['http://feeds.example.com/show', 'http://feeds.example.com/show'],
  ['https://feeds.example.com:8443/show', 'https://feeds.example.com:8443/show'],
  [`${DIARY_OF_A_CEO}?feed=SupporterSecretAlpha`, `${DIARY_OF_A_CEO}?feed=SupporterSecretAlpha`],
  [`${DIARY_OF_A_CEO}/?format=rss`, `${DIARY_OF_A_CEO}?format=rss`],
  ['https://Me:Pw@RSS2.flightcast.com/xmsftuzjjykcmqwolaqn6mdn', 'https://Me:Pw@rss2.flightcast.com/xmsftuzjjykcmqwolaqn6mdn'],
  [
    'https://rss2.flightcast.com/SECRET0123456789abcdef/../xmsftuzjjykcmqwolaqn6mdn',
    'https://rss2.flightcast.com/SECRET0123456789abcdef/../xmsftuzjjykcmqwolaqn6mdn',
  ],
  ['https://feeds.example.com/my%20Show', 'https://feeds.example.com/my%20Show'],
  ['https://feeds.example.com', 'https://feeds.example.com'],
  ['https://feeds.example.com/', 'https://feeds.example.com'],
  ['ftp://feeds.example.com/show', ''],
  ['https://feeds.example.com/my show', ''],
  ['https://', ''],
  ['not a url', ''],
];

afterEach(() => {
  onListedFeedsChange(null);
  setListedFeedAddresses([]);
});

function show(id: string, feedUrl: string, settings: Partial<Podcast['settings']> = {}): Podcast {
  return {
    id,
    feedUrl,
    title: `Show ${id}`,
    author: '',
    description: '',
    artworkUrl: '',
    categories: [],
    explicit: false,
    lastRefreshedAt: NOW,
    subscribedAt: NOW,
    settings: { ...DEFAULT_PODCAST_SETTINGS, ...settings },
  };
}

function episode(podcastId: string): Episode {
  return {
    id: 'ep-1',
    podcastId,
    guid: GUID,
    title: 'Episode',
    description: '',
    pubDate: NOW - DAY_MS,
    durationMs: 3_600_000,
    positionMs: 0,
    mediaUrl: MEDIA_URL,
    mediaType: 'audio',
    mimeType: 'audio/mpeg',
    fileSizeBytes: 1,
    isPlayed: false,
    isStarred: false,
    downloadStatus: 'not_downloaded',
    downloadProgress: 0,
    chapters: [],
    bookmarks: [],
    addedAt: NOW,
  };
}

describe('listedFeedAddress: one address on device and server', () => {
  it('keeps the query, the login and the path as given; drops only what spells one address', () => {
    for (const [given, address] of LISTING_ADDRESS_ROWS) assert.equal(listedFeedAddress(given), address, given);
  });

  it('hashes it with plain sha256, as the server does', () => {
    assert.equal(listingHash(DIARY_OF_A_CEO), sha256Hex(DIARY_OF_A_CEO));
    // The same value the server's test pins (feedDirectoryList.test.mjs).
    assert.equal(listingHash(DIARY_OF_A_CEO), '745d7b1424a2c5ffd8b196774cc4c98aae30d8beed83f8411ffe779345b328f5');
  });
});

describe('A token-shaped feed path is public where Podcast Index lists the feed', () => {
  it('reads the four shows as private by shape alone, as before', () => {
    for (const url of LISTED_SHOWS) {
      assert.equal(classifyFeedShape(url), 'path-token', url);
      assert.equal(classifyFeedPrivacy(url), 'path-token', url);
      assert.equal(isPrivateEpisodeForNotes({ feedUrl: url, mediaUrl: MEDIA_URL }), true, url);
    }
  });

  it('calls them public once listed, at their listing address', () => {
    setListedFeedAddresses(LISTED_SHOWS);
    for (const url of LISTED_SHOWS) {
      assert.equal(classifyFeedPrivacy(url), null, url);
      assert.equal(isPrivateEpisodeForNotes({ feedUrl: url, mediaUrl: MEDIA_URL }), false, url);
      assert.equal(classifyFeedShape(url), 'path-token', 'the shape rule itself is unchanged');
    }
    assert.equal(classifyFeedPrivacy('https://RSS2.flightcast.com/xmsftuzjjykcmqwolaqn6mdn/#latest'), null);
  });

  it('never strips a query, a login or a dot segment to find a listing (review: Carbon F1)', () => {
    setListedFeedAddresses(LISTED_SHOWS);
    for (const url of [
      `${DIARY_OF_A_CEO}?feed=SupporterSecretAlpha`,
      `${DIARY_OF_A_CEO}?format=rss`,
      'https://rss2.flightcast.com/SECRET0123456789abcdef/../xmsftuzjjykcmqwolaqn6mdn',
      'https://rss2.flightcast.com/./xmsftuzjjykcmqwolaqn6mdn',
    ]) {
      assert.equal(classifyFeedPrivacy(url), 'path-token', url);
      assert.equal(isListedFeedAddress(url), false, url);
    }
    assert.equal(classifyFeedPrivacy('https://me:pw@rss2.flightcast.com/xmsftuzjjykcmqwolaqn6mdn'), 'credentials');
    assert.equal(classifyFeedPrivacy(DIARY_OF_A_CEO, { username: 'me' }), 'credentials');
    assert.equal(classifyFeedPrivacy(DIARY_OF_A_CEO, { hasPassword: true }), 'credentials');
    assert.equal(classifyFeedPrivacy('http://rss2.flightcast.com/xmsftuzjjykcmqwolaqn6mdn'), 'path-token');
    assert.equal(classifyFeedPrivacy(MEMBER_FEED), 'path-token');
  });

  it('names a query that may carry access before the token path, listed or not (review: Neon F4)', () => {
    assert.equal(classifyFeedShape(`${MEMBER_FEED}?token=abc`), 'query');
    setListedFeedAddresses([`${DIARY_OF_A_CEO}?auth=x`]);
    assert.equal(classifyFeedPrivacy(`${DIARY_OF_A_CEO}?auth=x`), 'query');
  });

  it('tells the store when the listed set changes, and only then (review: Carbon F5)', () => {
    const heard: number[] = [];
    onListedFeedsChange((addresses) => heard.push(addresses.size));
    setListedFeedAddresses([DIARY_OF_A_CEO]);
    setListedFeedAddresses([DIARY_OF_A_CEO]);
    setListedFeedAddresses([DIARY_OF_A_CEO, THE_TOAST]);
    assert.deepEqual(heard, [1, 2]);
  });
});

describe('Which shows the app asks about (listingCandidates)', () => {
  it('asks about every show whose only private sign is its token path, however it was added', () => {
    const shows = [
      show('ceo', DIARY_OF_A_CEO),
      show('toast', `${THE_TOAST}/`),
      show('member', MEMBER_FEED), // added by its address: only its hash will leave the device
      show('login', MEIDASTOUCH, { username: 'listener' }), // a saved login keeps it private
      show('query', `${FORTY_EIGHT_HOURS}?token=abc`), // a token query keeps it private
      show('public', 'https://feeds.megaphone.fm/GLT1412515089'), // public by its shape
      show('again', DIARY_OF_A_CEO),
    ];
    assert.deepEqual(listingCandidates(shows), [DIARY_OF_A_CEO, THE_TOAST, MEMBER_FEED]);
  });

  it('keeps asking about a listed show it already calls public', () => {
    setListedFeedAddresses([DIARY_OF_A_CEO]);
    assert.deepEqual(listingCandidates([show('ceo', DIARY_OF_A_CEO)]), [DIARY_OF_A_CEO]);
  });
});

describe('Listing answers (feedListing.ts)', () => {
  it('reads the server: one boolean per hash sent, else an error for each', () => {
    assert.deepEqual(readListingAnswers({ listed: [true, false] }, 2), ['listed', 'unlisted']);
    assert.deepEqual(readListingAnswers({ listed: [true] }, 2), ['error', 'error']);
    assert.deepEqual(readListingAnswers({ listed: [true, 'yes'] }, 2), ['error', 'error']);
    assert.deepEqual(readListingAnswers({ error: 'FEED_LIST_UNAVAILABLE' }, 1), ['error']);
    assert.deepEqual(readListingAnswers(null, 1), ['error']);
  });

  it('re-asks a listing after a week and a miss after a day', () => {
    let listings: FeedListings = {};
    listings = applyListingAnswer(listings, DIARY_OF_A_CEO, 'listed', NOW);
    listings = applyListingAnswer(listings, MEMBER_FEED, 'unlisted', NOW);
    assert.equal(isListingDue(listings[DIARY_OF_A_CEO], NOW + LISTED_RECHECK_MS - 1), false);
    assert.equal(isListingDue(listings[DIARY_OF_A_CEO], NOW + LISTED_RECHECK_MS), true);
    assert.equal(isListingDue(listings[MEMBER_FEED], NOW + UNLISTED_RECHECK_MS - 1), false);
    assert.equal(isListingDue(listings[MEMBER_FEED], NOW + UNLISTED_RECHECK_MS), true);
    assert.equal(isListingDue(undefined, NOW), true);
    assert.equal(LISTED_RECHECK_MS, 7 * DAY_MS);
    assert.equal(UNLISTED_RECHECK_MS, DAY_MS);
  });

  it('keeps the last definite answer through an error, and lets a later one replace it', () => {
    let listings = applyListingAnswer({}, DIARY_OF_A_CEO, 'listed', NOW);
    listings = applyListingAnswer(listings, DIARY_OF_A_CEO, 'error', NOW + LISTED_RECHECK_MS);
    assert.deepEqual(listedAddressesOf(listings), [DIARY_OF_A_CEO]);
    listings = applyListingAnswer(listings, DIARY_OF_A_CEO, 'unlisted', NOW + LISTED_RECHECK_MS);
    assert.deepEqual(listedAddressesOf(listings), []);
  });

  it('never drops a listing for room; only the oldest misses go (review: DeepSeek F3)', () => {
    let listings: FeedListings = applyListingAnswer({}, DIARY_OF_A_CEO, 'listed', NOW - DAY_MS);
    for (let i = 0; i <= MAX_UNLISTED_RECORDS; i += 1) {
      listings = applyListingAnswer(listings, `https://feeds.example.com/${i}`, 'unlisted', NOW + i);
    }
    assert.deepEqual(listedAddressesOf(listings), [DIARY_OF_A_CEO]);
    assert.equal(Object.keys(listings).length, MAX_UNLISTED_RECORDS + 1);
    assert.equal(listings['https://feeds.example.com/0'], undefined, 'the oldest miss left');
  });

  it('reads a saved map strictly', () => {
    const saved: Record<string, unknown> = {
      [DIARY_OF_A_CEO]: { listed: true, checkedAt: NOW },
      [MEMBER_FEED]: { listed: false, checkedAt: NOW },
      'not a url': { listed: true, checkedAt: NOW },
      [THE_TOAST]: { listed: 'yes', checkedAt: NOW },
      [MEIDASTOUCH]: { listed: true },
      [`${MEMBER_FEED}/`]: { listed: true, checkedAt: NOW }, // not in its listing form
    };
    assert.deepEqual(parseStoredFeedListings(saved), {
      [DIARY_OF_A_CEO]: { listed: true, checkedAt: NOW },
      [MEMBER_FEED]: { listed: false, checkedAt: NOW },
    });
    assert.deepEqual(parseStoredFeedListings(null), {});
  });
});

describe('The listing service (feedListingService.ts)', () => {
  type Answer = 'listed' | 'unlisted' | 'error';
  function harness(answers: Record<string, Answer>, saved: unknown = undefined, failLoads = 0) {
    const clock = { now: NOW };
    const batches: string[][] = [];
    const saves: FeedListings[] = [];
    let loadsLeftToFail = failLoads;
    const byHash = Object.fromEntries(Object.entries(answers).map(([url, answer]) => [listingHash(url), answer]));
    const service = createFeedListingService({
      load: async () => {
        if (loadsLeftToFail-- > 0) throw new Error('damaged');
        return saved;
      },
      save: async (listings) => {
        saves.push(listings);
      },
      ask: async (hashes) => {
        batches.push([...hashes]);
        return hashes.map((hash) => byHash[hash] ?? 'unlisted');
      },
      now: () => clock.now,
    });
    return { service, batches, saves, clock };
  }
  const library = [show('ceo', DIARY_OF_A_CEO), show('member', MEMBER_FEED), show('toast', THE_TOAST)];

  it('loads saved answers into the rule before anything asks', async () => {
    const { service, batches } = harness({}, { [DIARY_OF_A_CEO]: { listed: true, checkedAt: NOW } });
    await service.load();
    assert.equal(classifyFeedPrivacy(DIARY_OF_A_CEO), null);
    assert.deepEqual(batches, []);
  });

  it('asks about every candidate by hash only, saves and applies the answers', async () => {
    const { service, batches, saves } = harness({ [DIARY_OF_A_CEO]: 'listed', [THE_TOAST]: 'listed' });
    await service.load();
    await service.refresh(library);
    assert.deepEqual(batches, [[DIARY_OF_A_CEO, MEMBER_FEED, THE_TOAST].map(listingHash)]);
    for (const hash of batches.flat()) assert.match(hash, /^[0-9a-f]{64}$/, 'never an address');
    assert.equal(classifyFeedPrivacy(DIARY_OF_A_CEO), null);
    assert.equal(classifyFeedPrivacy(THE_TOAST), null);
    assert.equal(classifyFeedPrivacy(MEMBER_FEED), 'path-token');
    assert.deepEqual(Object.keys(saves.at(-1) ?? {}).sort(), [DIARY_OF_A_CEO, MEMBER_FEED, THE_TOAST].sort());
  });

  it('sends at most LISTING_BATCH_SIZE hashes a request', async () => {
    const many = Array.from({ length: LISTING_BATCH_SIZE + 1 }, (_, i) => show(`s${i}`, `https://feeds.example.com/s/${'a'.repeat(20)}${i}`));
    const { service, batches } = harness({});
    await service.load();
    await service.refresh(many);
    assert.deepEqual(batches.map((batch) => batch.length), [LISTING_BATCH_SIZE, 1]);
  });

  it('asks again only when due, and after an error only after a short wait (review: Carbon F6, Neon F5)', async () => {
    const { service, batches, clock } = harness({ [DIARY_OF_A_CEO]: 'listed', [THE_TOAST]: 'error' });
    await service.load();
    await service.refresh(library);
    await service.refresh(library);
    assert.equal(batches.length, 1);
    assert.equal(classifyFeedPrivacy(THE_TOAST), 'path-token', 'an error never makes a feed public');
    clock.now += LISTING_RETRY_MS;
    await service.refresh(library);
    assert.deepEqual(batches[1], [listingHash(THE_TOAST)]);
    clock.now += LISTED_RECHECK_MS;
    await service.refresh(library);
    assert.equal(batches.length, 3);
  });

  it('runs one refresh at a time; a later one asks what is still due when the first ends', async () => {
    const { service, batches } = harness({ [DIARY_OF_A_CEO]: 'listed' });
    await service.load();
    await Promise.all([service.refresh(library), service.refresh([...library, show('new', FORTY_EIGHT_HOURS)])]);
    assert.deepEqual(batches, [[DIARY_OF_A_CEO, MEMBER_FEED, THE_TOAST].map(listingHash), [listingHash(FORTY_EIGHT_HOURS)]]);
  });

  it('a new show’s refresh resolves with its answer applied, so the subscribe can wait on it (review: Carbon F2)', async () => {
    const { service } = harness({ [THE_TOAST]: 'listed' });
    await service.load();
    await service.refresh([show('toast', THE_TOAST)]);
    assert.equal(planAdTimesAsk({ smartSkipMode: 'auto', feedUrl: THE_TOAST, episodeGuid: GUID, mediaUrl: MEDIA_URL }).ask, true);
  });

  it('never saves over answers it could not read, and reads them again on the next refresh (review: DeepSeek F3)', async () => {
    const { service, saves } = harness({ [THE_TOAST]: 'listed' }, { [DIARY_OF_A_CEO]: { listed: true, checkedAt: NOW } }, 1);
    await service.load();
    assert.equal(classifyFeedPrivacy(DIARY_OF_A_CEO), 'path-token', 'unread for now');
    await service.refresh([show('toast', THE_TOAST)]);
    assert.equal(classifyFeedPrivacy(DIARY_OF_A_CEO), null, 'read again before asking');
    assert.deepEqual(Object.keys(saves.at(-1) ?? {}).sort(), [DIARY_OF_A_CEO, THE_TOAST].sort());
  });
});

describe('askFeedListings asks the server by hash', () => {
  async function withFetch(stub: typeof fetch, run: () => Promise<void>): Promise<void> {
    const original = globalThis.fetch;
    globalThis.fetch = stub;
    try {
      await run();
    } finally {
      globalThis.fetch = original;
    }
  }

  it('posts the hashes alone and reads one answer per hash', async () => {
    const sent: { url: string; body: unknown }[] = [];
    const stub = (async (input: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ listed: [true, false] }), { headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const hashes = [listingHash(DIARY_OF_A_CEO), listingHash(MEMBER_FEED)];
    await withFetch(stub, async () => {
      assert.deepEqual(await askFeedListings(hashes), ['listed', 'unlisted']);
    });
    assert.equal(sent.length, 1);
    assert.ok(new URL(sent[0].url).pathname.endsWith('/directory/listed'));
    assert.deepEqual(sent[0].body, { hashes });
    assert.ok(!JSON.stringify(sent).includes('flightcast'), 'no address leaves the device');
  });

  it('reads a failed request or a list not built yet as an error for each hash', async () => {
    const offline = (async () => {
      throw new Error('offline');
    }) as typeof fetch;
    const notReady = (async () =>
      new Response(JSON.stringify({ error: 'FEED_LIST_UNAVAILABLE' }), { status: 503 })) as typeof fetch;
    for (const stub of [offline, notReady]) {
      await withFetch(stub, async () => {
        assert.deepEqual(await askFeedListings([listingHash(DIARY_OF_A_CEO)]), ['error']);
      });
    }
  });
});

describe('Episode keys of a listed show', () => {
  const ceo = show('ceo', DIARY_OF_A_CEO);
  const note = (overrides: Partial<EpisodeNote> = {}) =>
    ({ feedUrl: DIARY_OF_A_CEO, episodeGuid: GUID, mediaUrl: MEDIA_URL, ...overrides }) as EpisodeNote;
  const v1Key = computeEpisodeKey({ feedUrl: DIARY_OF_A_CEO, guid: GUID });
  const v2Key = computePrivateEpisodeKey({ mediaUrl: MEDIA_URL, guid: GUID, sourceUrl: DIARY_OF_A_CEO }).episodeKey;

  it('switch from the private key to the feed key everywhere the app sends one', () => {
    assert.equal(queueNoteKeys(note(), {}).serverEpisodeKey, v2Key, 'unlisted: private');
    setListedFeedAddresses([DIARY_OF_A_CEO]);
    assert.deepEqual(queueNoteKeys(note(), {}), { serverEpisodeKey: v1Key, publicFeedUrl: DIARY_OF_A_CEO });
    const archived = archiveStoreIdentity({ feedUrl: DIARY_OF_A_CEO, episodeGuid: GUID, mediaUrl: MEDIA_URL });
    assert.deepEqual(archived, { episodeKey: v1Key, feedUrl: DIARY_OF_A_CEO, guid: GUID });
    const ask = planAdTimesAsk({ smartSkipMode: 'auto', feedUrl: DIARY_OF_A_CEO, episodeGuid: GUID, mediaUrl: MEDIA_URL });
    assert.deepEqual(ask, { ask: true, episodeKey: v1Key, payload: { episodeKey: v1Key, feedUrl: DIARY_OF_A_CEO, guid: GUID } });
    const align = canRequestVideoAlignment({ episode: episode('ceo'), podcast: ceo });
    assert.equal(align.allowed && align.episodeKey, v1Key);
    assert.equal(shareableFeedUrl(ceo), DIARY_OF_A_CEO);
  });

  it('keep the same local key either way, so notes and ad times on the device are found as before', () => {
    const before = captureEpisodeKey({ feedUrl: DIARY_OF_A_CEO, episodeGuid: GUID, mediaUrl: MEDIA_URL });
    setListedFeedAddresses([DIARY_OF_A_CEO]);
    assert.equal(captureEpisodeKey({ feedUrl: DIARY_OF_A_CEO, episodeGuid: GUID, mediaUrl: MEDIA_URL }), before);
    assert.equal(before, v1Key);
  });

  it('keep a note made while the feed was private on its private key, so its paid job is found', () => {
    const sourceHash = computePrivateSourceHash(DIARY_OF_A_CEO);
    const earlier = note({ isPrivateFeed: true, privateSourceHash: sourceHash });
    setListedFeedAddresses([DIARY_OF_A_CEO]);
    assert.equal(queueNoteKeys(earlier, {}).serverEpisodeKey, v2Key);
    assert.equal(alternateKeyedNote(earlier, {}), undefined, 'its record decides: no other key');
    const again = recapturedNote(earlier, { feedUrl: DIARY_OF_A_CEO, mediaUrl: MEDIA_URL });
    assert.equal(again.isPrivateFeed, true);
    assert.equal(again.privateSourceHash, sourceHash);
    assert.equal(queueNoteKeys(again, {}).serverEpisodeKey, v2Key);
  });

  it('still find an archived copy stored under the private key, so it is never archived and paid twice', () => {
    const copy: ArchivedEpisodeItem = {
      episodeKey: v2Key,
      podcastTitle: ceo.title,
      episodeTitle: 'Episode',
      bytes: 1_000,
      archivedAtMs: NOW,
      monthlyCostMicros: 1,
      isShared: false,
      status: 'active',
    };
    setListedFeedAddresses([DIARY_OF_A_CEO]);
    assert.equal(findArchivedCopy(episode('ceo'), ceo, [copy], archiveLibrary([ceo])), copy);
  });
});

describe('A note whose key hangs on a listing is looked up under both keys (review: DeepSeek F2, F3)', () => {
  const v1Key = computeEpisodeKey({ feedUrl: DIARY_OF_A_CEO, guid: GUID });
  const v2Key = computePrivateEpisodeKey({ mediaUrl: MEDIA_URL, guid: GUID, sourceUrl: DIARY_OF_A_CEO }).episodeKey;
  const note = (overrides: Partial<EpisodeNote> = {}) =>
    ({
      episodeKey: v1Key,
      feedUrl: DIARY_OF_A_CEO,
      episodeGuid: GUID,
      mediaUrl: MEDIA_URL,
      podcastTitle: 'Show',
      episodeTitle: 'Episode',
      publishedAt: NOW,
      durationSec: 3600,
      ...overrides,
    }) as EpisodeNote;
  const ready = { status: 'ready' } as unknown as LookupNoteResponse;

  function server(hits: Record<string, LookupNoteResponse>) {
    const looked: string[] = [];
    const queued: QueueNoteRequestPayload[] = [];
    return {
      looked,
      queued,
      deps: {
        lookup: async (episodeKey: string) => {
          looked.push(episodeKey);
          return hits[episodeKey] ?? ({ status: 'miss' } as LookupNoteResponse);
        },
        queue: async (payload: QueueNoteRequestPayload) => {
          queued.push(payload);
          return { status: 'queued', jobId: 'job-1' } as unknown as QueueNoteResponse;
        },
        keys: (n: EpisodeNote) => queueNoteKeys(n, {}),
        alternate: (n: EpisodeNote) => alternateKeyedNote(n, {}),
        isAborted: () => false,
        onSwitch: () => {},
      },
    };
  }

  it('finds an older note’s paid job under the private key once the feed is listed, and keeps it there', async () => {
    setListedFeedAddresses([DIARY_OF_A_CEO]);
    const { deps, looked, queued } = server({ [v2Key]: ready });
    const result = await runCaptureServerStep({ note: note() }, deps);
    assert.deepEqual(looked, [v1Key, v2Key]);
    assert.deepEqual(queued, [], 'nothing charged again');
    assert.equal(result.via, 'lookup');
    if (result.via !== 'lookup') return;
    assert.equal(result.note.isPrivateFeed, true);
    assert.equal(result.note.privateSourceHash, computePrivateSourceHash(DIARY_OF_A_CEO));
    assert.equal(queueNoteKeys(result.note, {}).serverEpisodeKey, v2Key, 'it stays on its key');
  });

  it('finds a public note’s job under the feed key when its listing is gone', async () => {
    const { deps, looked, queued } = server({ [v1Key]: ready });
    const result = await runCaptureServerStep({ note: note() }, deps);
    assert.deepEqual(looked, [v2Key, v1Key]);
    assert.deepEqual(queued, []);
    assert.equal(result.via, 'lookup');
  });

  it('queues under its current key when both miss', async () => {
    setListedFeedAddresses([DIARY_OF_A_CEO]);
    const { deps, looked, queued } = server({});
    await runCaptureServerStep({ note: note() }, deps);
    assert.deepEqual(looked, [v1Key, v2Key]);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].episodeKey, v1Key);
  });

  it('tries no other key when a listing cannot decide: a record, a login, a query, a public feed', () => {
    assert.equal(alternateKeyedNote(note({ isPrivateFeed: true }), {}), undefined);
    assert.equal(alternateKeyedNote(note({ privateSourceHash: computePrivateSourceHash(DIARY_OF_A_CEO) }), {}), undefined);
    assert.equal(alternateKeyedNote(note(), { username: 'listener' }), undefined);
    assert.equal(alternateKeyedNote(note({ feedUrl: `${DIARY_OF_A_CEO}?format=rss` }), {}), undefined);
    assert.equal(alternateKeyedNote(note({ feedUrl: 'https://feeds.megaphone.fm/GLT1412515089' }), {}), undefined);
    assert.equal(alternateKeyedNote(note({ feedUrl: MEMBER_FEED }), {})?.episodeKey, computeEpisodeKey({ feedUrl: MEMBER_FEED, guid: GUID }));
  });
});

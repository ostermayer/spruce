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
  applyEvidence,
  applyListingAnswer,
  EVIDENCE_RECHECK_MS,
  FeedListings,
  identityLists,
  isListingDue,
  isSearchDue,
  keepOnly,
  LISTED_RECHECK_MS,
  listedAddressesOf,
  listingCandidates,
  listingHash,
  MAX_TITLE_SEARCHES_PER_REFRESH,
  parseStoredFeedListings,
  readListingAnswers,
  UNLISTED_RECHECK_MS,
} from '../discovery/feedListing';
import { createFeedListingService, LISTING_BATCH_SIZE, LISTING_RETRY_MS } from '../discovery/feedListingService';
import { askFeedListings, lookupFreshPodcastArtwork, searchDirectoryFeedUrls } from '../discovery/directoryService';
import { DirectoryShowIdentity } from '../discovery/showIdentity';
import {
  computeEpisodeKey,
  computePrivateEpisodeKey,
  computePrivateSourceHash,
  EpisodeNote,
  isPrivateEpisodeForNotes,
  ArchivedEpisodeItem,
  sha256Hex,
} from '../notes/notesModel';
import { archiveStoreIdentity, buildQueueNotePayload, isPrivateEpisodeCapture, queueNoteKeys } from '../notes/captureKeys';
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
// A listed show the listener saved a login for.
const LOGIN_FEED = 'https://feeds.megaphone.fm/LISTENERLOGIN1234567890';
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
  ['https://rss2.flightcast.com:0443/xmsftuzjjykcmqwolaqn6mdn', DIARY_OF_A_CEO],
  ['http://feeds.example.com:80/show', 'http://feeds.example.com/show'],
  ['http://feeds.example.com/show', 'http://feeds.example.com/show'],
  ['https://feeds.example.com:8443/show', 'https://feeds.example.com:8443/show'],
  [`${DIARY_OF_A_CEO}?feed=SupporterSecretAlpha`, `${DIARY_OF_A_CEO}?feed=SupporterSecretAlpha`],
  [`${DIARY_OF_A_CEO}/?format=rss`, `${DIARY_OF_A_CEO}?format=rss`],
  ['https://Me:Pw@RSS2.flightcast.com/xmsftuzjjykcmqwolaqn6mdn', 'https://Me:Pw@rss2.flightcast.com/xmsftuzjjykcmqwolaqn6mdn'],
  ['https://feeds.example.com/my%20Show', 'https://feeds.example.com/my%20Show'],
  [
    'https://feeds.example.com/émissions/9f86d081884c7d659a2feaa0c55ad015',
    'https://feeds.example.com/%C3%A9missions/9f86d081884c7d659a2feaa0c55ad015',
  ],
  ["https://feeds.example.com/show?name=it's", 'https://feeds.example.com/show?name=it%27s'],
  ['https://feeds.example.com', 'https://feeds.example.com'],
  ['https://feeds.example.com/', 'https://feeds.example.com'],
  ['https://rss2.flightcast.com/SECRET0123456789abcdef/../xmsftuzjjykcmqwolaqn6mdn', ''],
  ['https://rss2.flightcast.com/./xmsftuzjjykcmqwolaqn6mdn', ''],
  ['https://rss2.flightcast.com/%2e%2E/xmsftuzjjykcmqwolaqn6mdn', ''],
  ['https://bücher.example/feed', ''],
  ['https://feeds.example.com/a\\b', ''],
  ['https://feeds.example.com/a|b', ''],
  ['https://feeds.example.com:99999/show', ''],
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

function episode(podcastId: string, guid = GUID): Episode {
  return {
    id: 'ep-1',
    podcastId,
    guid,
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

/** The identity the Add tab saves for a show added from a directory row listing `feedUrl`. */
const fromDirectory = (feedUrl: string, ids: DirectoryShowIdentity = { itunesId: '1291423644' }): DirectoryShowIdentity => ({
  ...ids,
  alternateFeedUrls: [feedUrl],
});

describe('listedFeedAddress: one address on device and server (review: Neon F6, Carbon F6)', () => {
  it('spells an address as `new URL` does, and refuses what `new URL` would rewrite', () => {
    for (const [given, address] of LISTING_ADDRESS_ROWS) assert.equal(listedFeedAddress(given), address, given);
  });

  it('gives a listable address and its `new URL` form one listing address', () => {
    for (const [given, address] of LISTING_ADDRESS_ROWS) {
      if (address) assert.equal(listedFeedAddress(new URL(given.trim()).href), address, given);
    }
  });

  it('hashes it with plain sha256, as the server reads it', () => {
    assert.equal(listingHash(DIARY_OF_A_CEO), sha256Hex(DIARY_OF_A_CEO));
    // The same value the server's test pins (feedDirectoryList.test.mjs).
    assert.equal(listingHash(DIARY_OF_A_CEO), '745d7b1424a2c5ffd8b196774cc4c98aae30d8beed83f8411ffe779345b328f5');
  });
});

describe('A token-shaped feed path is public where a directory lists the feed', () => {
  it('reads the four shows as private by shape alone', () => {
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
    }
    assert.equal(classifyFeedPrivacy('https://RSS2.flightcast.com/xmsftuzjjykcmqwolaqn6mdn/#latest'), null);
  });

  it('never strips a query, a login or a dot segment to find a listing', () => {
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
    assert.equal(classifyFeedPrivacy('http://rss2.flightcast.com/xmsftuzjjykcmqwolaqn6mdn'), 'path-token');
  });

  it('names a query that may carry access before the token path, listed or not', () => {
    assert.equal(classifyFeedShape(`${MEMBER_FEED}?token=abc`), 'query');
    setListedFeedAddresses([`${DIARY_OF_A_CEO}?auth=x`]);
    assert.equal(classifyFeedPrivacy(`${DIARY_OF_A_CEO}?auth=x`), 'query');
  });

  it('reads a token path as listed for a pinned key, never a login', () => {
    assert.equal(classifyFeedPrivacy(DIARY_OF_A_CEO, undefined, { tokenPathListed: true }), null);
    assert.equal(classifyFeedPrivacy(DIARY_OF_A_CEO, { username: 'me' }, { tokenPathListed: true }), 'credentials');
  });

  it('tells the store when the listed set changes, and only then', () => {
    const heard: number[] = [];
    onListedFeedsChange((addresses) => heard.push(addresses.size));
    setListedFeedAddresses([DIARY_OF_A_CEO]);
    setListedFeedAddresses([DIARY_OF_A_CEO]);
    setListedFeedAddresses([DIARY_OF_A_CEO, THE_TOAST]);
    assert.deepEqual(heard, [1, 2]);
  });
});

describe('Which shows the app looks into, and the evidence it needs (review: GLM F3)', () => {
  it('looks into every show whose only private sign is its token path', () => {
    const shows = [
      show('ceo', DIARY_OF_A_CEO),
      show('toast', `${THE_TOAST}/`),
      show('member', MEMBER_FEED),
      show('login', LOGIN_FEED, { username: 'listener' }),
      show('query', `${FORTY_EIGHT_HOURS}?token=abc`),
      show('public', 'https://feeds.megaphone.fm/GLT1412515089'),
      show('dots', 'https://rss2.flightcast.com/./xmsftuzjjykcmqwolaqn6mdn'),
      show('again', DIARY_OF_A_CEO),
    ];
    assert.deepEqual(
      listingCandidates(shows).map((c) => c.address),
      [DIARY_OF_A_CEO, THE_TOAST, MEMBER_FEED]
    );
  });

  it('counts a saved directory row only with directory ids and this exact address', () => {
    assert.equal(identityLists(fromDirectory(DIARY_OF_A_CEO), DIARY_OF_A_CEO), true);
    assert.equal(identityLists(fromDirectory(`${DIARY_OF_A_CEO}/`), DIARY_OF_A_CEO), true);
    assert.equal(identityLists(fromDirectory('https://rss.example.com/other'), DIARY_OF_A_CEO), false);
    assert.equal(identityLists({ alternateFeedUrls: [DIARY_OF_A_CEO] }, DIARY_OF_A_CEO), false);
    assert.equal(identityLists(undefined, DIARY_OF_A_CEO), false);
  });

  it('calls an address listed only with evidence and the server, both', () => {
    let listings: FeedListings = applyListingAnswer({}, DIARY_OF_A_CEO, 'listed', NOW);
    assert.deepEqual(listedAddressesOf(listings), [], 'the server alone never flips a feed');
    listings = applyEvidence(listings, DIARY_OF_A_CEO, true, NOW);
    assert.deepEqual(listedAddressesOf(listings), [DIARY_OF_A_CEO]);
    listings = applyListingAnswer(listings, DIARY_OF_A_CEO, 'unlisted', NOW);
    assert.deepEqual(listedAddressesOf(listings), []);
  });

  it('asks the server only with evidence, and searches again for a miss after a week', () => {
    assert.equal(isListingDue(undefined, NOW), false);
    assert.equal(isListingDue({ evidence: true }, NOW), true);
    const listed = { evidence: true, listed: true, checkedAt: NOW };
    assert.equal(isListingDue(listed, NOW + LISTED_RECHECK_MS - 1), false);
    assert.equal(isListingDue(listed, NOW + LISTED_RECHECK_MS), true);
    assert.equal(isListingDue({ ...listed, listed: false }, NOW + UNLISTED_RECHECK_MS), true);
    assert.equal(isSearchDue(undefined, NOW), true);
    assert.equal(isSearchDue({ evidence: true }, NOW), false);
    assert.equal(isSearchDue({ evidence: false, searchedAt: NOW }, NOW + EVIDENCE_RECHECK_MS - 1), false);
    assert.equal(isSearchDue({ evidence: false, searchedAt: NOW }, NOW + EVIDENCE_RECHECK_MS), true);
    assert.equal(LISTED_RECHECK_MS, 7 * DAY_MS);
  });

  it('keeps the last definite answer through an error, and forgets shows no longer in the library', () => {
    let listings = applyEvidence(applyListingAnswer({}, DIARY_OF_A_CEO, 'listed', NOW), DIARY_OF_A_CEO, true, NOW);
    listings = applyListingAnswer(listings, DIARY_OF_A_CEO, 'error', NOW + LISTED_RECHECK_MS);
    assert.deepEqual(listedAddressesOf(listings), [DIARY_OF_A_CEO]);
    assert.deepEqual(keepOnly(listings, new Set([THE_TOAST])), {});
    assert.equal(keepOnly(listings, new Set([DIARY_OF_A_CEO])), listings, 'unchanged: the same object');
  });

  it('reads a saved map strictly', () => {
    const saved: Record<string, unknown> = {
      [DIARY_OF_A_CEO]: { listed: true, checkedAt: NOW, evidence: true },
      [MEMBER_FEED]: { evidence: false, searchedAt: NOW },
      [THE_TOAST]: { listed: true, checkedAt: NOW }, // an answer from before evidence: kept, not public
      'not a url': { listed: true, checkedAt: NOW, evidence: true },
      [MEIDASTOUCH]: { listed: 'yes', evidence: 'yes' },
      [`${MEMBER_FEED}/`]: { listed: true, checkedAt: NOW, evidence: true },
    };
    const parsed = parseStoredFeedListings(saved);
    assert.deepEqual(parsed, {
      [DIARY_OF_A_CEO]: { listed: true, checkedAt: NOW, evidence: true },
      [MEMBER_FEED]: { evidence: false, searchedAt: NOW },
      [THE_TOAST]: { listed: true, checkedAt: NOW },
    });
    assert.deepEqual(listedAddressesOf(parsed), [DIARY_OF_A_CEO]);
    assert.deepEqual(parseStoredFeedListings(null), {});
  });

  it('reads the server: one boolean per hash sent, else an error for each', () => {
    assert.deepEqual(readListingAnswers({ listed: [true, false] }, 2), ['listed', 'unlisted']);
    assert.deepEqual(readListingAnswers({ listed: [true] }, 2), ['error', 'error']);
    assert.deepEqual(readListingAnswers({ error: 'FEED_LIST_UNAVAILABLE' }, 1), ['error']);
  });
});

describe('The listing service (feedListingService.ts)', () => {
  type Answer = 'listed' | 'unlisted' | 'error';
  function harness(
    answers: Record<string, Answer>,
    searches: Record<string, string[] | null> = {},
    { saved = undefined as unknown, failLoads = 0, failSaves = 0 } = {}
  ) {
    const clock = { now: NOW };
    const batches: string[][] = [];
    const searched: string[] = [];
    const saves: FeedListings[] = [];
    let loadsLeftToFail = failLoads;
    let savesLeftToFail = failSaves;
    const byHash = Object.fromEntries(Object.entries(answers).map(([url, answer]) => [listingHash(url), answer]));
    const service = createFeedListingService({
      load: async () => {
        if (loadsLeftToFail-- > 0) throw new Error('read failed');
        return saved;
      },
      save: async (listings) => {
        if (savesLeftToFail-- > 0) throw new Error('write failed');
        saves.push(listings);
      },
      ask: async (hashes) => {
        batches.push([...hashes]);
        return hashes.map((hash) => byHash[hash] ?? 'unlisted');
      },
      search: async (title) => {
        searched.push(title);
        return title in searches ? searches[title] : [];
      },
      now: () => clock.now,
    });
    return { service, batches, searched, saves, clock };
  }
  const ceo = show('ceo', DIARY_OF_A_CEO);
  const toast = show('toast', THE_TOAST);
  const member = show('member', MEMBER_FEED);
  const identities = { ceo: fromDirectory(DIARY_OF_A_CEO) };

  it('loads saved answers into the rule before anything asks', async () => {
    const { service, batches } = harness({}, {}, { saved: { [DIARY_OF_A_CEO]: { listed: true, checkedAt: NOW, evidence: true } } });
    await service.load();
    assert.equal(classifyFeedPrivacy(DIARY_OF_A_CEO), null);
    assert.deepEqual(batches, []);
  });

  it('takes a saved directory row as evidence, a title search otherwise, and asks by hash only those with evidence', async () => {
    const { service, batches, searched } = harness(
      { [DIARY_OF_A_CEO]: 'listed', [THE_TOAST]: 'listed', [MEMBER_FEED]: 'listed' },
      { 'Show toast': ['https://other.example/feed', `${THE_TOAST}/`], 'Show member': ['https://other.example/feed'] }
    );
    await service.load();
    await service.refresh([ceo, toast, member], identities, { wholeLibrary: true });
    assert.deepEqual(searched, ['Show toast', 'Show member'], 'a show from a directory row needs no search');
    assert.deepEqual(batches, [[DIARY_OF_A_CEO, THE_TOAST].map(listingHash)], 'no evidence, no hash sent');
    for (const hash of batches.flat()) assert.match(hash, /^[0-9a-f]{64}$/, 'never an address');
    assert.equal(classifyFeedPrivacy(DIARY_OF_A_CEO), null);
    assert.equal(classifyFeedPrivacy(THE_TOAST), null);
    assert.equal(classifyFeedPrivacy(MEMBER_FEED), 'path-token', 'the server alone never flips a feed (review: GLM F3)');
  });

  it('searches at most MAX_TITLE_SEARCHES_PER_REFRESH times a refresh, then the rest', async () => {
    const many = Array.from({ length: MAX_TITLE_SEARCHES_PER_REFRESH + 2 }, (_, i) => show(`s${i}`, `https://feeds.example.com/s/${'a'.repeat(20)}${i}`));
    const { service, searched } = harness({});
    await service.load();
    await service.refresh(many, {}, { wholeLibrary: true });
    assert.equal(searched.length, MAX_TITLE_SEARCHES_PER_REFRESH);
    await service.refresh(many, {}, { wholeLibrary: true });
    assert.equal(searched.length, MAX_TITLE_SEARCHES_PER_REFRESH + 2);
  });

  it('sends at most LISTING_BATCH_SIZE hashes a request', async () => {
    const many = Array.from({ length: LISTING_BATCH_SIZE + 1 }, (_, i) => show(`s${i}`, `https://feeds.example.com/s/${'a'.repeat(20)}${i}`));
    const rows = Object.fromEntries(many.map((s) => [s.id, fromDirectory(s.feedUrl)]));
    const { service, batches } = harness({});
    await service.load();
    await service.refresh(many, rows, { wholeLibrary: true });
    assert.deepEqual(batches.map((batch) => batch.length), [LISTING_BATCH_SIZE, 1]);
  });

  it('asks again only when due, after an error a short wait later (review: Carbon F6, Neon F5)', async () => {
    const { service, batches, searched, clock } = harness({ [DIARY_OF_A_CEO]: 'listed', [THE_TOAST]: 'error' }, { 'Show toast': null });
    await service.load();
    await service.refresh([ceo, toast], { ...identities, toast: fromDirectory(THE_TOAST) }, { wholeLibrary: true });
    await service.refresh([ceo, toast], { ...identities, toast: fromDirectory(THE_TOAST) }, { wholeLibrary: true });
    assert.equal(batches.length, 1);
    assert.equal(classifyFeedPrivacy(THE_TOAST), 'path-token', 'an error never makes a feed public');
    clock.now += LISTING_RETRY_MS;
    await service.refresh([ceo, toast], { ...identities, toast: fromDirectory(THE_TOAST) }, { wholeLibrary: true });
    assert.deepEqual(batches[1], [listingHash(THE_TOAST)]);
    assert.deepEqual(searched, []);
  });

  it('retries a failed title search after a short wait', async () => {
    const { service, searched, clock } = harness({}, { 'Show toast': null });
    await service.load();
    await service.refresh([toast], {}, { wholeLibrary: true });
    await service.refresh([toast], {}, { wholeLibrary: true });
    assert.equal(searched.length, 1);
    clock.now += LISTING_RETRY_MS;
    await service.refresh([toast], {}, { wholeLibrary: true });
    assert.equal(searched.length, 2);
  });

  it('forgets an unsubscribed show’s answers on a whole-library refresh, never on one show’s (review: Astra F14)', async () => {
    const { service, saves } = harness({ [DIARY_OF_A_CEO]: 'listed', [THE_TOAST]: 'listed' }, { 'Show toast': [THE_TOAST] });
    await service.load();
    await service.refresh([ceo, toast], identities, { wholeLibrary: true });
    assert.equal(classifyFeedPrivacy(THE_TOAST), null);
    await service.refresh([ceo], identities);
    assert.equal(classifyFeedPrivacy(THE_TOAST), null, 'one show’s refresh keeps the others');
    await service.refresh([ceo], identities, { wholeLibrary: true });
    assert.equal(classifyFeedPrivacy(THE_TOAST), 'path-token');
    assert.deepEqual(Object.keys(saves.at(-1) ?? {}), [DIARY_OF_A_CEO]);
  });

  it('saves again after a failed save, even with nothing to ask (review: Astra F15)', async () => {
    const { service, saves } = harness({ [DIARY_OF_A_CEO]: 'unlisted' }, {}, { failSaves: 1 });
    await service.load();
    await service.refresh([ceo], identities, { wholeLibrary: true });
    assert.equal(saves.length, 0);
    await service.refresh([ceo], identities, { wholeLibrary: true });
    assert.equal(saves.length, 1);
    assert.equal(saves[0][DIARY_OF_A_CEO].listed, false);
  });

  it('never saves over answers it could not read, and reads them again first', async () => {
    const { service, saves } = harness(
      { [THE_TOAST]: 'listed' },
      {},
      { saved: { [DIARY_OF_A_CEO]: { listed: true, checkedAt: NOW, evidence: true } }, failLoads: 1 }
    );
    await service.load();
    assert.equal(classifyFeedPrivacy(DIARY_OF_A_CEO), 'path-token', 'unread for now');
    await service.refresh([ceo, toast], { toast: fromDirectory(THE_TOAST) }, { wholeLibrary: true });
    assert.equal(classifyFeedPrivacy(DIARY_OF_A_CEO), null, 'read again before asking');
    assert.deepEqual(Object.keys(saves.at(-1) ?? {}).sort(), [DIARY_OF_A_CEO, THE_TOAST].sort());
  });

  it('runs one refresh at a time; one with nothing to do never waits (review: Astra F19)', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const asked: string[][] = [];
    const service = createFeedListingService({
      load: async () => undefined,
      save: async () => {},
      ask: async (hashes) => {
        asked.push([...hashes]);
        await held;
        return hashes.map((): 'listed' => 'listed');
      },
      search: async () => [],
      now: () => NOW,
    });
    await service.load();
    const slow = service.refresh([ceo], identities);
    let publicDone = false;
    await service.refresh([show('pub', 'https://feeds.megaphone.fm/GLT1412515089')]).then(() => (publicDone = true));
    assert.equal(publicDone, true, 'not held by the running refresh');
    const second = service.refresh([ceo, toast], { ...identities, toast: fromDirectory(THE_TOAST) });
    release();
    await Promise.all([slow, second]);
    assert.deepEqual(asked, [[listingHash(DIARY_OF_A_CEO)], [listingHash(THE_TOAST)]]);
  });
});

describe('Requests to the server', () => {
  async function withFetch(stub: typeof fetch, run: () => Promise<void>): Promise<void> {
    const original = globalThis.fetch;
    globalThis.fetch = stub;
    try {
      await run();
    } finally {
      globalThis.fetch = original;
    }
  }
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('posts listing hashes alone and reads one answer per hash', async () => {
    const sent: { url: string; body: unknown }[] = [];
    const stub = (async (input: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return json({ listed: [true, false] });
    }) as typeof fetch;
    const hashes = [listingHash(DIARY_OF_A_CEO), listingHash(MEMBER_FEED)];
    await withFetch(stub, async () => {
      assert.deepEqual(await askFeedListings(hashes), ['listed', 'unlisted']);
    });
    assert.ok(new URL(sent[0].url).pathname.endsWith('/directory/listed'));
    assert.deepEqual(sent[0].body, { hashes });
    assert.ok(!JSON.stringify(sent).includes('flightcast'), 'no address leaves the device');
  });

  it('reads a failed listing request as an error for each hash', async () => {
    const offline = (async () => {
      throw new Error('offline');
    }) as typeof fetch;
    for (const stub of [offline, (async () => json({ error: 'FEED_LIST_UNAVAILABLE' }, 503)) as typeof fetch]) {
      await withFetch(stub, async () => {
        assert.deepEqual(await askFeedListings([listingHash(DIARY_OF_A_CEO)]), ['error']);
      });
    }
  });

  it('searches by title only and reads each row’s own address', async () => {
    const urls: string[] = [];
    const stub = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return json({ available: true, feeds: [{ url: THE_TOAST, originalUrl: 'https://old.example/feed' }, { title: 'no url' }] });
    }) as typeof fetch;
    await withFetch(stub, async () => {
      assert.deepEqual(await searchDirectoryFeedUrls('The Toast'), [THE_TOAST]);
    });
    const asked = new URL(urls[0]);
    assert.ok(asked.pathname.endsWith('/directory/search'));
    assert.equal(asked.searchParams.get('q'), 'The Toast');
    await withFetch((async () => json({ available: false, feeds: [] })) as typeof fetch, async () => {
      assert.equal(await searchDirectoryFeedUrls('The Toast'), null);
    });
  });

  it('never sends a feed’s fragment to a directory (review: Astra F7)', async () => {
    const urls: string[] = [];
    const stub = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return json({ available: true, feed: null, feeds: [] });
    }) as typeof fetch;
    setListedFeedAddresses([DIARY_OF_A_CEO]);
    await withFetch(stub, async () => {
      await lookupFreshPodcastArtwork(`${DIARY_OF_A_CEO}#personal-bookmark`);
    });
    assert.ok(urls.length > 0);
    for (const url of urls) assert.ok(!decodeURIComponent(url).includes('personal-bookmark'), url);
    assert.equal(shareableFeedUrl(show('ceo', `${DIARY_OF_A_CEO}#personal-bookmark`)), DIARY_OF_A_CEO);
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

  it('send the feed as subscribed, without its fragment, keyed by its canonical form (review: Astra F13)', () => {
    const subscribed = 'https://feeds.example.org/0123456789abcdef0123/';
    setListedFeedAddresses([listedFeedAddress(subscribed)]);
    const keys = queueNoteKeys(note({ feedUrl: `${subscribed}#bookmark` }), {});
    assert.equal(keys.publicFeedUrl, subscribed);
    assert.equal(keys.serverEpisodeKey, computeEpisodeKey({ feedUrl: subscribed.slice(0, -1), guid: GUID }));
    const payload = buildQueueNotePayload(
      { mediaUrl: MEDIA_URL, episodeGuid: GUID, podcastTitle: 'P', episodeTitle: 'E', publishedAt: NOW, durationSec: 60 } as EpisodeNote,
      keys
    );
    assert.equal(payload.feedUrl, subscribed);
  });

  it('keep an episode the app gave a made-up GUID on its private key (review: Astra F6)', () => {
    setListedFeedAddresses([DIARY_OF_A_CEO]);
    const madeUp = 'guid_0123456789abcd';
    assert.equal(isPrivateEpisodeCapture({ feedUrl: DIARY_OF_A_CEO, episodeGuid: madeUp, mediaUrl: MEDIA_URL }), true);
    assert.equal(isPrivateEpisodeCapture({ feedUrl: DIARY_OF_A_CEO, episodeGuid: GUID, mediaUrl: MEDIA_URL }), false);
    const archived = archiveStoreIdentity({ feedUrl: DIARY_OF_A_CEO, episodeGuid: madeUp, mediaUrl: MEDIA_URL });
    assert.equal(archived.feedUrl, undefined);
    assert.equal(archived.episodeKey, computePrivateEpisodeKey({ mediaUrl: MEDIA_URL, guid: madeUp, sourceUrl: DIARY_OF_A_CEO }).episodeKey);
    // A feed public by its shape keeps sending as before.
    const plain = 'https://feeds.megaphone.fm/GLT1412515089';
    assert.equal(isPrivateEpisodeCapture({ feedUrl: plain, episodeGuid: madeUp, mediaUrl: MEDIA_URL }), false);
  });

  it('keep the same local key either way, so notes and ad times on the device are found as before', () => {
    const before = captureEpisodeKey({ feedUrl: DIARY_OF_A_CEO, episodeGuid: GUID, mediaUrl: MEDIA_URL });
    setListedFeedAddresses([DIARY_OF_A_CEO]);
    assert.equal(captureEpisodeKey({ feedUrl: DIARY_OF_A_CEO, episodeGuid: GUID, mediaUrl: MEDIA_URL }), before);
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
    setListedFeedAddresses([]);
    const publicCopy = { ...copy, episodeKey: v1Key, feedUrl: DIARY_OF_A_CEO, guid: GUID };
    assert.equal(findArchivedCopy(episode('ceo'), ceo, [publicCopy], archiveLibrary([ceo])), publicCopy);
  });
});

describe('Keys are pinned: a listing that comes or goes never re-keys a note (review: Astra F1–F5, Neon F4, Carbon F4, DeepSeek F1)', () => {
  const v1Key = computeEpisodeKey({ feedUrl: DIARY_OF_A_CEO, guid: GUID });
  const v2Key = computePrivateEpisodeKey({ mediaUrl: MEDIA_URL, guid: GUID, sourceUrl: DIARY_OF_A_CEO }).episodeKey;
  const sourceHash = computePrivateSourceHash(DIARY_OF_A_CEO);
  const note = (overrides: Partial<EpisodeNote> = {}) =>
    ({ feedUrl: DIARY_OF_A_CEO, episodeGuid: GUID, mediaUrl: MEDIA_URL, ...overrides }) as EpisodeNote;

  it('a note made while listed keeps its feed key after the listing goes, through Retry too', () => {
    const made = note({ isPrivateFeed: false });
    setListedFeedAddresses([DIARY_OF_A_CEO]);
    assert.equal(queueNoteKeys(made, {}).serverEpisodeKey, v1Key);
    setListedFeedAddresses([]);
    assert.equal(queueNoteKeys(made, {}).serverEpisodeKey, v1Key, 'delisted: same key, its job is found');
    const retried = recapturedNote(made, { feedUrl: DIARY_OF_A_CEO, mediaUrl: MEDIA_URL });
    assert.equal(retried.isPrivateFeed, false);
    assert.equal(retried.privateSourceHash, undefined);
    assert.equal(queueNoteKeys(retried, {}).serverEpisodeKey, v1Key);
    // A fresh audio link that keeps the keys is still taken.
    const fresh = 'https://cdn.example.com/ep-1.mp3?signed=1';
    assert.equal(recapturedNote(made, { feedUrl: DIARY_OF_A_CEO, mediaUrl: fresh }).mediaUrl, fresh);
  });

  it('a note made while private keeps its private key after the feed is listed', () => {
    const made = note({ isPrivateFeed: true, privateSourceHash: sourceHash });
    setListedFeedAddresses([DIARY_OF_A_CEO]);
    assert.equal(queueNoteKeys(made, {}).serverEpisodeKey, v2Key);
    const retried = recapturedNote(made, { feedUrl: DIARY_OF_A_CEO, mediaUrl: MEDIA_URL });
    assert.equal(retried.isPrivateFeed, true);
    assert.equal(queueNoteKeys(retried, {}).serverEpisodeKey, v2Key);
  });

  it('a login added still makes a public note private, as for any feed (ADR-032)', () => {
    const made = note({ isPrivateFeed: false });
    const withLogin = recapturedNote(made, { feedUrl: DIARY_OF_A_CEO, mediaUrl: MEDIA_URL, username: 'listener' });
    assert.equal(withLogin.isPrivateFeed, true);
  });

  it('a note with no record yet follows today’s rule, and records it on its next capture', () => {
    const old = note();
    assert.equal(queueNoteKeys(old, {}).serverEpisodeKey, v2Key);
    setListedFeedAddresses([DIARY_OF_A_CEO]);
    assert.equal(queueNoteKeys(old, {}).serverEpisodeKey, v1Key);
    const captured = recapturedNote(old, { feedUrl: DIARY_OF_A_CEO, mediaUrl: MEDIA_URL });
    assert.equal(captured.isPrivateFeed, false);
    setListedFeedAddresses([]);
    assert.equal(queueNoteKeys(captured, {}).serverEpisodeKey, v1Key, 'pinned from then on');
  });
});

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_PODCAST_SETTINGS, Episode, Podcast } from '../../models/types';
import { classifyFeedPrivacy, classifyFeedShape } from '../discovery/feedPrivacy';
import { isListedFeedAddress, listedFeedAddress, setListedFeedAddresses } from '../discovery/listedFeeds';
import {
  applyListingAnswer,
  FeedListings,
  isListingDue,
  LISTED_RECHECK_MS,
  listedAddressesOf,
  listingCandidates,
  MAX_FEED_LISTINGS,
  parseStoredFeedListings,
  readListingAnswer,
  UNLISTED_RECHECK_MS,
} from '../discovery/feedListing';
import { createFeedListingService, LISTING_RETRY_MS } from '../discovery/feedListingService';
import { askFeedListing } from '../discovery/directoryService';
import { DirectoryShowIdentity } from '../discovery/showIdentity';
import {
  computeEpisodeKey,
  computePrivateEpisodeKey,
  computePrivateSourceHash,
  EpisodeNote,
  isPrivateEpisodeForNotes,
  ArchivedEpisodeItem,
} from '../notes/notesModel';
import { archiveStoreIdentity, queueNoteKeys } from '../notes/captureKeys';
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

afterEach(() => setListedFeedAddresses([]));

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

/** The identity the Add tab saves for a show added from a directory row listing `feedUrl`. */
const fromDirectory = (feedUrl: string, ids: DirectoryShowIdentity = { itunesId: '1291423644' }): DirectoryShowIdentity => ({
  ...ids,
  alternateFeedUrls: [feedUrl],
});

describe('A token-shaped feed path is public where a public directory lists the feed', () => {
  it('reads the four shows as private by shape alone, as before', () => {
    for (const url of LISTED_SHOWS) {
      assert.equal(classifyFeedShape(url), 'path-token', url);
      assert.equal(classifyFeedPrivacy(url), 'path-token', url);
      assert.equal(isPrivateEpisodeForNotes({ feedUrl: url, mediaUrl: MEDIA_URL }), true, url);
    }
  });

  it('calls them public once listed, at their canonical address', () => {
    setListedFeedAddresses(LISTED_SHOWS);
    for (const url of LISTED_SHOWS) {
      assert.equal(classifyFeedPrivacy(url), null, url);
      assert.equal(isPrivateEpisodeForNotes({ feedUrl: url, mediaUrl: MEDIA_URL }), false, url);
      assert.equal(classifyFeedShape(url), 'path-token', 'the shape rule itself is unchanged');
    }
    // Host case, a trailing slash and the fragment spell the same address.
    assert.equal(classifyFeedPrivacy('https://RSS2.flightcast.com/xmsftuzjjykcmqwolaqn6mdn/#latest'), null);
    assert.equal(listedFeedAddress(`${THE_TOAST}/`), THE_TOAST);
  });

  it('keeps every other private sign: a token feed nobody lists, a token query, a login, saved credentials', () => {
    setListedFeedAddresses(LISTED_SHOWS);
    assert.equal(classifyFeedPrivacy(MEMBER_FEED), 'path-token');
    assert.equal(classifyFeedPrivacy(`${DIARY_OF_A_CEO}?token=abc`), 'query');
    assert.equal(classifyFeedPrivacy('https://me:pw@rss2.flightcast.com/xmsftuzjjykcmqwolaqn6mdn'), 'credentials');
    assert.equal(classifyFeedPrivacy(DIARY_OF_A_CEO, { username: 'me' }), 'credentials');
    assert.equal(classifyFeedPrivacy(DIARY_OF_A_CEO, { hasPassword: true }), 'credentials');
    // Notes are stricter: any query is private there.
    assert.equal(isPrivateEpisodeForNotes({ feedUrl: `${DIARY_OF_A_CEO}?format=rss`, mediaUrl: MEDIA_URL }), true);
    // Another scheme is another address.
    assert.equal(classifyFeedPrivacy('http://rss2.flightcast.com/xmsftuzjjykcmqwolaqn6mdn'), 'path-token');
    assert.equal(isListedFeedAddress('not a url'), false);
  });
});

describe('Which shows the app may ask about (listingCandidates)', () => {
  it('asks only for a token feed whose saved directory identity lists that exact address', () => {
    const shows = [
      show('ceo', DIARY_OF_A_CEO),
      show('toast', `${THE_TOAST}/`), // the same address as the identity's, spelled with a slash
      show('member', MEMBER_FEED), // added by URL: no identity, so its address never leaves the device
      show('moved', MEIDASTOUCH), // the identity lists another address
      show('noids', FORTY_EIGHT_HOURS), // a row with no directory ids
      show('login', LOGIN_FEED, { username: 'listener' }), // a saved login keeps it private, listed or not
      show('public', 'https://feeds.megaphone.fm/GLT1412515089'), // public by its shape: nothing to ask
    ];
    const identities: Record<string, DirectoryShowIdentity> = {
      ceo: fromDirectory(DIARY_OF_A_CEO),
      toast: fromDirectory(THE_TOAST, { podcastGuid: '82421610-30bc-5211-9fee-5b788bc86012' }),
      moved: fromDirectory('https://rss.example.com/meidastouch'),
      noids: { alternateFeedUrls: [FORTY_EIGHT_HOURS] },
      login: fromDirectory(LOGIN_FEED),
      public: fromDirectory('https://feeds.megaphone.fm/GLT1412515089'),
    };
    assert.deepEqual(listingCandidates(shows, identities), [DIARY_OF_A_CEO, THE_TOAST]);
  });

  it('keeps asking about a listed show it already calls public', () => {
    setListedFeedAddresses([DIARY_OF_A_CEO]);
    assert.deepEqual(listingCandidates([show('ceo', DIARY_OF_A_CEO)], { ceo: fromDirectory(DIARY_OF_A_CEO) }), [DIARY_OF_A_CEO]);
  });
});

describe('Listing answers (feedListing.ts)', () => {
  it('reads the proxy: the exact address listed, another address or none, or no answer', () => {
    const body = (url: string | null) => ({ available: true, feed: url ? { url } : null });
    assert.equal(readListingAnswer(body(DIARY_OF_A_CEO), DIARY_OF_A_CEO), 'listed');
    assert.equal(readListingAnswer(body(`${DIARY_OF_A_CEO}/`), DIARY_OF_A_CEO), 'listed');
    assert.equal(readListingAnswer(body('http://rss2.flightcast.com/xmsftuzjjykcmqwolaqn6mdn'), DIARY_OF_A_CEO), 'unlisted');
    assert.equal(readListingAnswer(body(null), DIARY_OF_A_CEO), 'unlisted');
    // An older server answers a directory miss as unavailable: asked again later, never "unlisted".
    assert.equal(readListingAnswer({ available: false, feeds: [], temporarilyUnavailable: true }, DIARY_OF_A_CEO), 'error');
    assert.equal(readListingAnswer('junk', DIARY_OF_A_CEO), 'error');
  });

  it('re-asks a listing after 30 days and a miss after a day', () => {
    let listings: FeedListings = {};
    listings = applyListingAnswer(listings, DIARY_OF_A_CEO, 'listed', NOW);
    listings = applyListingAnswer(listings, MEMBER_FEED, 'unlisted', NOW);
    assert.equal(isListingDue(listings[DIARY_OF_A_CEO], NOW + LISTED_RECHECK_MS - 1), false);
    assert.equal(isListingDue(listings[DIARY_OF_A_CEO], NOW + LISTED_RECHECK_MS), true);
    assert.equal(isListingDue(listings[MEMBER_FEED], NOW + UNLISTED_RECHECK_MS - 1), false);
    assert.equal(isListingDue(listings[MEMBER_FEED], NOW + UNLISTED_RECHECK_MS), true);
    assert.equal(isListingDue(undefined, NOW), true);
    assert.equal(LISTED_RECHECK_MS, 30 * DAY_MS);
    assert.equal(UNLISTED_RECHECK_MS, DAY_MS);
  });

  it('keeps the last definite answer through an error, and lets a later one replace it', () => {
    let listings = applyListingAnswer({}, DIARY_OF_A_CEO, 'listed', NOW);
    listings = applyListingAnswer(listings, DIARY_OF_A_CEO, 'error', NOW + LISTED_RECHECK_MS);
    assert.deepEqual(listedAddressesOf(listings), [DIARY_OF_A_CEO]);
    listings = applyListingAnswer(listings, DIARY_OF_A_CEO, 'unlisted', NOW + LISTED_RECHECK_MS);
    assert.deepEqual(listedAddressesOf(listings), []);
  });

  it('reads a saved map strictly and keeps at most the newest MAX_FEED_LISTINGS', () => {
    const saved: Record<string, unknown> = {
      [DIARY_OF_A_CEO]: { listed: true, checkedAt: NOW },
      [MEMBER_FEED]: { listed: false, checkedAt: NOW },
      'not a url': { listed: true, checkedAt: NOW },
      [THE_TOAST]: { listed: 'yes', checkedAt: NOW },
      [MEIDASTOUCH]: { listed: true },
      [`${MEMBER_FEED}/`]: { listed: true, checkedAt: NOW }, // not in its canonical form
    };
    assert.deepEqual(parseStoredFeedListings(saved), {
      [DIARY_OF_A_CEO]: { listed: true, checkedAt: NOW },
      [MEMBER_FEED]: { listed: false, checkedAt: NOW },
    });
    assert.deepEqual(parseStoredFeedListings(null), {});
    const many = Object.fromEntries(
      Array.from({ length: MAX_FEED_LISTINGS + 5 }, (_, i) => [`https://feeds.example.com/${i}`, { listed: true, checkedAt: NOW + i }])
    );
    const kept = parseStoredFeedListings(many);
    assert.equal(Object.keys(kept).length, MAX_FEED_LISTINGS);
    assert.equal(kept['https://feeds.example.com/0'], undefined, 'the oldest answers leave first');
  });
});

describe('The listing service (feedListingService.ts)', () => {
  function harness(answers: Record<string, 'listed' | 'unlisted' | 'error'>, saved: unknown = undefined) {
    const clock = { now: NOW };
    const asked: string[] = [];
    const saves: FeedListings[] = [];
    const service = createFeedListingService({
      load: async () => saved,
      save: async (listings) => {
        saves.push(listings);
      },
      ask: async (address) => {
        asked.push(address);
        return answers[address] ?? 'unlisted';
      },
      now: () => clock.now,
    });
    return { service, asked, saves, clock };
  }
  const library = [show('ceo', DIARY_OF_A_CEO), show('member', MEMBER_FEED), show('toast', THE_TOAST)];
  const identities = { ceo: fromDirectory(DIARY_OF_A_CEO), toast: fromDirectory(THE_TOAST) };

  it('loads saved answers into the rule before anything asks', async () => {
    const { service, asked } = harness({}, { [DIARY_OF_A_CEO]: { listed: true, checkedAt: NOW } });
    await service.load();
    assert.equal(classifyFeedPrivacy(DIARY_OF_A_CEO), null);
    assert.deepEqual(asked, []);
  });

  it('asks only for candidates, by their canonical address, saves and applies the answers', async () => {
    const { service, asked, saves } = harness({ [DIARY_OF_A_CEO]: 'listed', [THE_TOAST]: 'listed' });
    await service.load();
    await service.refresh(library, identities);
    assert.deepEqual(asked, [DIARY_OF_A_CEO, THE_TOAST], 'never the member feed added by URL');
    assert.equal(classifyFeedPrivacy(DIARY_OF_A_CEO), null);
    assert.equal(classifyFeedPrivacy(THE_TOAST), null);
    assert.equal(classifyFeedPrivacy(MEMBER_FEED), 'path-token');
    assert.deepEqual(Object.keys(saves.at(-1) ?? {}).sort(), [DIARY_OF_A_CEO, THE_TOAST].sort());
  });

  it('asks again only when due, and after an error only after a short wait', async () => {
    const { service, asked, clock } = harness({ [DIARY_OF_A_CEO]: 'listed', [THE_TOAST]: 'error' });
    await service.load();
    await service.refresh(library, identities);
    await service.refresh(library, identities);
    assert.deepEqual(asked, [DIARY_OF_A_CEO, THE_TOAST]);
    assert.equal(classifyFeedPrivacy(THE_TOAST), 'path-token', 'an error never makes a feed public');
    clock.now += LISTING_RETRY_MS;
    await service.refresh(library, identities);
    assert.deepEqual(asked, [DIARY_OF_A_CEO, THE_TOAST, THE_TOAST]);
    clock.now += LISTED_RECHECK_MS;
    await service.refresh(library, identities);
    assert.equal(asked.filter((url) => url === DIARY_OF_A_CEO).length, 2);
  });

  it('runs one refresh at a time', async () => {
    const { service, asked } = harness({ [DIARY_OF_A_CEO]: 'listed' });
    await service.load();
    await Promise.all([service.refresh(library, identities), service.refresh(library, identities)]);
    assert.equal(asked.filter((url) => url === DIARY_OF_A_CEO).length, 1);
  });
});

describe('askFeedListing reads the server directory proxy', () => {
  async function withFetch(stub: typeof fetch, run: () => Promise<void>): Promise<void> {
    const original = globalThis.fetch;
    globalThis.fetch = stub;
    try {
      await run();
    } finally {
      globalThis.fetch = original;
    }
  }

  it('sends the canonical address alone and reads the answer', async () => {
    const urls: string[] = [];
    const stub = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ available: true, feed: { url: DIARY_OF_A_CEO } }), {
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    await withFetch(stub, async () => {
      assert.equal(await askFeedListing(DIARY_OF_A_CEO), 'listed');
    });
    assert.equal(urls.length, 1);
    const asked = new URL(urls[0]);
    assert.ok(asked.pathname.endsWith('/directory/byfeedurl'));
    assert.deepEqual([...asked.searchParams.entries()], [['url', DIARY_OF_A_CEO]]);
  });

  it('reads a failed request as an error', async () => {
    const stub = (async () => {
      throw new Error('offline');
    }) as typeof fetch;
    await withFetch(stub, async () => {
      assert.equal(await askFeedListing(DIARY_OF_A_CEO), 'error');
    });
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

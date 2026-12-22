import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { setListedFeedAddresses } from '../discovery/listedFeeds';
import { restoredEpisodeGuid } from '../notes/archiveIdentity';
import { archivePlaybackEpisodeId } from '../notes/archivePlayback';
import { deriveFallbackGuid } from '../parser/feedParser';
import { computeEpisodeKey } from '../notes/notesModel';
import { identifierCarriesToken } from '../utils/mediaAccess';
import {
  backgroundAlignRequest,
  canRequestVideoAlignment,
  FOUND_ALIGN_TTL_MS,
  fetchVideoAlignment,
  MAX_CACHED_ALIGN_ENTRIES,
  NEGATIVE_ALIGN_TTL_MS,
  parseStoredVideoAlignCache,
  VIDEO_SHOW_MISS_COOLDOWN_MS,
  VideoAlignCacheMap,
  VideoAlignmentResult,
  VideoAlignRequest,
  VideoShowMissMap,
} from '../playback/videoAlignClient';
import {
  BACKGROUND_RETRY_MS,
  chapterOffsetsFor,
  createVideoLookup,
  planEpisodeWatchVideo,
  planWatchVideo,
  requestBackgroundVideoLookup,
  shouldAskInBackground,
} from '../playback/videoLookup';
import { EpisodeVideoSource, youtubeVideoSource } from '../playback/videoSources';

const YT_ID = 'dQw4w9WgXcQ';
const YT_ID_2 = 'abc123XYZ_-';
const SP_ID = '4rOoJ6Egrf8K2IrywzwOMk';
const DAY_MS = 24 * 60 * 60 * 1000;

const publicPod = {
  feedUrl: 'https://feeds.example.com/public.xml',
  isImportedMedia: false,
  settings: {},
};
const publicEp = {
  id: 'ep-1',
  podcastId: 'pod-1',
  guid: 'ep-guid-1',
  mediaUrl: 'https://cdn.example.com/ep1.mp3',
  pubDate: Date.UTC(2026, 11, 1),
};

function fetchReturning(body: unknown, status = 200, seen?: unknown[]): typeof fetch {
  return (async (_url: string, init?: RequestInit) => {
    seen?.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
}

function allowedRequest(): VideoAlignRequest {
  const gate = canRequestVideoAlignment({ episode: publicEp, podcast: publicPod });
  assert.equal(gate.allowed, true);
  if (!gate.allowed) throw new Error('unreachable');
  return { episodeKey: gate.episodeKey, feedUrl: gate.feedUrl, guid: gate.guid };
}

describe('Watch Video server lookup: request shape and answers', () => {
  it('sends feedUrl and guid that make the episode key, and a video id only when there is one', async () => {
    const request = allowedRequest();
    assert.equal(request.episodeKey, computeEpisodeKey({ feedUrl: request.feedUrl, guid: request.guid }));
    assert.equal(request.feedUrl, publicPod.feedUrl);
    assert.equal(request.guid, publicEp.guid);

    const seen: unknown[] = [];
    await fetchVideoAlignment({ ...request, videoId: YT_ID, fetchImpl: fetchReturning({}, 200, seen) });
    await fetchVideoAlignment({ ...request, fetchImpl: fetchReturning({}, 200, seen) });
    assert.deepEqual(seen[0], { ...request, videoId: YT_ID });
    assert.deepEqual(seen[1], request);
  });

  it('reads the video the server found and its pending flag', async () => {
    const request = allowedRequest();
    const offsets = [
      { audioStartSec: 340, videoStartSec: 300 },
      { audioStartSec: 1245, videoStartSec: 1200 },
    ];
    const found = await fetchVideoAlignment({
      ...request,
      fetchImpl: fetchReturning({ available: true, videoId: YT_ID_2, offsets }),
    });
    assert.equal(found.available, true);
    assert.equal(found.videoId, YT_ID_2);

    const pending = await fetchVideoAlignment({
      ...request,
      fetchImpl: fetchReturning({ available: false, pending: true }),
    });
    assert.equal(pending.pending, true);
    assert.equal(pending.videoId, undefined);

    const forged = await fetchVideoAlignment({
      ...request,
      fetchImpl: fetchReturning({ available: false, videoId: 'javascript:alert(1)' }),
    });
    assert.equal(forged.videoId, undefined);

    const otherVideo = await fetchVideoAlignment({
      ...request,
      videoId: YT_ID,
      fetchImpl: fetchReturning({ available: true, videoId: YT_ID_2, offsets }),
    });
    assert.equal(otherVideo.available, false, 'offsets for another video never apply to ours');
  });
});

describe('Watch Video server lookup: device cache', () => {
  function fakeDeps(answers: VideoAlignmentResult[]) {
    const state = { now: Date.UTC(2026, 11, 14), fetches: 0, saved: {} as VideoAlignCacheMap };
    const deps = {
      loadCache: async () => state.saved,
      saveCache: async (cache: VideoAlignCacheMap) => {
        state.saved = cache;
      },
      fetchAlignment: async () => {
        const answer = answers[Math.min(state.fetches, answers.length - 1)];
        state.fetches += 1;
        return answer;
      },
      now: () => state.now,
    };
    return { state, deps };
  }
  const none = { available: false, offsets: [], youtubeChapters: [] };

  it('never caches a pending or failed answer, so the next tap asks again', async () => {
    const { state, deps } = fakeDeps([
      { ...none, pending: true },
      { ...none, transientFailure: true },
      { ...none, videoId: YT_ID },
    ]);
    const lookup = createVideoLookup(deps);
    const request = allowedRequest();
    assert.equal((await lookup.lookup(request)).retryLater, true);
    assert.equal((await lookup.lookup(request)).retryLater, true);
    assert.equal((await lookup.lookup(request)).videoId, YT_ID);
    assert.equal(state.fetches, 3);
    assert.equal(Object.keys(state.saved).length, 1);
  });

  it('keeps a miss for a day, then asks again; keeps a found alignment', async () => {
    const aligned = {
      available: true,
      videoId: YT_ID,
      offsets: [
        { audioStartSec: 0, videoStartSec: 0 },
        { audioStartSec: 300, videoStartSec: 280 },
      ],
      youtubeChapters: [],
    };
    const { state, deps } = fakeDeps([none, aligned]);
    const lookup = createVideoLookup(deps);
    const request = allowedRequest();
    await lookup.lookup(request);
    assert.equal(lookup.hasFreshMiss(request.episodeKey), true);
    await lookup.lookup(request);
    assert.equal(state.fetches, 1, 'a fresh miss is answered on the device');
    state.now += NEGATIVE_ALIGN_TTL_MS + 1;
    assert.equal(lookup.hasFreshMiss(request.episodeKey), false);
    assert.equal((await lookup.lookup(request)).offsets.length, 2);
    state.now += 6 * DAY_MS;
    await lookup.lookup(request);
    assert.equal(state.fetches, 2, 'a found alignment stays cached for a week');

    const restored = parseStoredVideoAlignCache(JSON.parse(JSON.stringify(state.saved)));
    assert.equal(Object.values(restored)[0]?.videoId, YT_ID);
  });

  it('asks again once a found video is a week old, so a wrong match heals (final check bound)', async () => {
    const aligned = (videoId: string) => ({
      available: true,
      videoId,
      offsets: [
        { audioStartSec: 0, videoStartSec: 0 },
        { audioStartSec: 300, videoStartSec: 280 },
      ],
      youtubeChapters: [],
    });
    const { state, deps } = fakeDeps([aligned(YT_ID), aligned(YT_ID_2)]);
    const request = allowedRequest();
    const first = createVideoLookup(deps);
    assert.equal((await first.lookup(request)).videoId, YT_ID);
    state.now += FOUND_ALIGN_TTL_MS - 1;
    assert.equal((await first.lookup(request)).videoId, YT_ID, 'still fresh');
    state.now += 1;
    // The app started again: the stored answer is read back from disk.
    const relaunched = createVideoLookup(deps);
    assert.equal((await relaunched.lookup(request)).videoId, YT_ID_2, 'the server is asked again');
    assert.equal(state.fetches, 2);
    assert.equal(Object.values(state.saved)[0]?.videoId, YT_ID_2, 'and its new answer is kept');
  });

  it('never keeps the server\'s pending miss; keeps its definite miss for a day', async () => {
    const answers = [{ available: false, pending: true }, { available: false }];
    let served = 0;
    const state = { now: Date.UTC(2026, 11, 14), saved: {} as VideoAlignCacheMap };
    const lookup = createVideoLookup({
      loadCache: async () => state.saved,
      saveCache: async (cache) => {
        state.saved = cache;
      },
      fetchAlignment: (request) =>
        fetchVideoAlignment({ ...request, fetchImpl: fetchReturning(answers[Math.min(served++, 1)]) }),
      now: () => state.now,
    });
    const request = allowedRequest();
    assert.equal((await lookup.lookup(request)).retryLater, true);
    assert.deepEqual(state.saved, {}, 'a pending miss is never kept');
    assert.equal(lookup.hasFreshMiss(request.episodeKey), false, 'the menu item stays');
    assert.equal((await lookup.lookup(request)).retryLater, false);
    assert.equal(lookup.hasFreshMiss(request.episodeKey), true);
    state.now += NEGATIVE_ALIGN_TTL_MS - 1;
    await lookup.lookup(request);
    assert.equal(served, 2, 'a definite miss is answered on the device for a day');
  });
});

describe('Watch Video server lookup: round 2 privacy gate', () => {
  it('asks nothing for a cleartext feed', () => {
    const feedUrl = 'http://feeds.example.com/public.xml';
    assert.equal(canRequestVideoAlignment({ episode: publicEp, podcast: { ...publicPod, feedUrl } }).allowed, false);
  });

  it('asks nothing for signed, private, encoded-token, membership or local-network audio', () => {
    const blockedMedia = [
      'https://s3.example.com/ep1.mp3?X-Amz-Signature=abc',
      'https://cdn.example.com/ep1.mp3?jwt=eyJhbGciOi',
      'https://cdn.example.com/ep1.mp3?%74oken=secret',
      'https://cdn.example.com/private/ep1.mp3',
      'https://cdn.example.com/p%72ivate/ep1.mp3',
      'https://cdn.example.com/p%72ivate/100%_ep1.mp3',
      'https://www.patreon.com/file?h=1&i=2',
      'https://spruceapp.fm/api/notes/archive/ep1.mp3',
      'https://192.168.1.5/ep1.mp3',
      'https://nas.local/ep1.mp3',
      'http://localhost:8080/ep1.mp3',
    ];
    for (const mediaUrl of blockedMedia) {
      const gate = canRequestVideoAlignment({ episode: { ...publicEp, mediaUrl }, podcast: publicPod });
      assert.equal(gate.allowed, false, mediaUrl);
    }
    const plainHttpAudio = { ...publicEp, mediaUrl: 'http://cdn.example.com/ep1.mp3?utm_source=rss' };
    assert.equal(canRequestVideoAlignment({ episode: plainHttpAudio, podcast: publicPod }).allowed, true);
  });

  it('asks nothing for a GUID that carries a token, such as an item link taken as the GUID', () => {
    for (const guid of ['https://show.example.com/ep/1?token=sample', 'https://u:p@show.example.com/ep/1']) {
      const gate = canRequestVideoAlignment({ episode: { ...publicEp, guid }, podcast: publicPod });
      assert.equal(gate.allowed, false, guid);
    }
  });
});

describe('Watch Video server lookup: privacy gate', () => {
  it('asks nothing for local-network feeds, token media or private feeds', () => {
    const blockedFeeds = [
      'http://192.168.1.5:8080/feed.xml',
      'https://nas.local./podcasts.xml',
      'https://localhost/rss.xml',
      'https://intranet/feed.xml',
      'https://media.company.internal/all-hands.xml',
      'https://router.home.arpa/feed.xml',
    ];
    for (const feedUrl of blockedFeeds) {
      const gate = canRequestVideoAlignment({ episode: publicEp, podcast: { ...publicPod, feedUrl } });
      assert.equal(gate.allowed, false, feedUrl);
    }
    const tokenMedia = { ...publicEp, mediaUrl: 'https://cdn.example.com/ep1.mp3?token=secret' };
    assert.equal(canRequestVideoAlignment({ episode: tokenMedia, podcast: publicPod }).allowed, false);
  });

  it('asks nothing for an episode whose feed has no guid', () => {
    const title = 'Episode 1';
    const madeUp = deriveFallbackGuid({ link: '', title, pubDate: publicEp.pubDate, mediaUrl: publicEp.mediaUrl });
    const fromMedia = deriveFallbackGuid({ link: '', title, pubDate: 0, mediaUrl: publicEp.mediaUrl });
    const cases = [
      { ...publicEp, guid: '' },
      { ...publicEp, guid: publicEp.id },
      { ...publicEp, guid: madeUp },
      { ...publicEp, guid: fromMedia, pubDate: 0 },
    ];
    for (const episode of cases) {
      assert.equal(canRequestVideoAlignment({ episode, podcast: publicPod }).allowed, false, episode.guid);
    }
    const realGuidUndated = { ...publicEp, guid: 'urn:show:ep-1', pubDate: 0 };
    assert.equal(canRequestVideoAlignment({ episode: realGuidUndated, podcast: publicPod }).allowed, true);
  });
});

describe('Watch Video plan', () => {
  const youtube: EpisodeVideoSource = { kind: 'youtube', url: `https://youtu.be/${YT_ID}`, youtubeVideoId: YT_ID };
  const spotify: EpisodeVideoSource = {
    kind: 'spotify',
    url: `https://open.spotify.com/episode/${SP_ID}`,
    spotifyEpisodeId: SP_ID,
  };
  const rss: EpisodeVideoSource = { kind: 'rss_video', url: 'https://cdn.example.com/v.mp4' };

  it('switches to the RSS stream, aligns a local YouTube link, or asks the server without one', () => {
    assert.equal(planWatchVideo({ sources: [rss, youtube], primary: rss, canAskServer: true }).kind, 'rss_video');
    assert.equal(planWatchVideo({ sources: [youtube], primary: youtube, canAskServer: true }).kind, 'youtube');
    assert.deepEqual(planWatchVideo({ sources: [spotify], primary: spotify, canAskServer: true }), {
      kind: 'discover',
      fallback: spotify,
    });
    assert.deepEqual(planWatchVideo({ sources: [], primary: null, canAskServer: true }), { kind: 'none' }, 'no known video');
    assert.equal(planWatchVideo({ sources: [], primary: null, canAskServer: false }).kind, 'none');
    assert.deepEqual(planWatchVideo({ sources: [spotify], primary: spotify, canAskServer: false }), {
      kind: 'open',
      source: spotify,
    });
  });

  it('asks the server nothing while Spruce already plays the episode\'s video', () => {
    assert.equal(
      planWatchVideo({ sources: [], primary: null, canAskServer: true, playingVideo: true }).kind,
      'none'
    );
    assert.deepEqual(planWatchVideo({ sources: [spotify], primary: spotify, canAskServer: true, playingVideo: true }), {
      kind: 'open',
      source: spotify,
    });
    assert.deepEqual(planWatchVideo({ sources: [rss, youtube], primary: youtube, canAskServer: true, playingVideo: true }), {
      kind: 'open',
      source: youtube,
    });
  });

  it('opens an explicit Spotify link as is when a lower-tier YouTube link exists', () => {
    assert.deepEqual(planWatchVideo({ sources: [spotify, youtube], primary: spotify, canAskServer: true }), {
      kind: 'open',
      source: spotify,
    });
  });

  it('uses server offsets, else matches local chapters to the server\'s YouTube chapters', () => {
    const offsets = [
      { audioStartSec: 0, videoStartSec: 0 },
      { audioStartSec: 300, videoStartSec: 280 },
    ];
    const chapters = [
      { startMs: 0, title: 'Intro' },
      { startMs: 340_000, title: 'Building Calm Software' },
      { startMs: 1_250_000, title: 'Mobile Audio Engine' },
    ];
    const youtubeChapters = [
      { startSec: 0, title: 'Intro' },
      { startSec: 300, title: 'Building Calm Software' },
      { startSec: 1200, title: 'Mobile Audio Engine' },
    ];
    assert.deepEqual(chapterOffsetsFor({ offsets, youtubeChapters: [] }, chapters), offsets);
    assert.equal(chapterOffsetsFor({ offsets: [], youtubeChapters }, chapters).length, 3);
    assert.deepEqual(chapterOffsetsFor({ offsets: [], youtubeChapters }, []), []);
  });
});

describe('Watch Video: the item shows only for a known video (Dan, 2026-12-16)', () => {
  const youtube = youtubeVideoSource(YT_ID)!;
  const promo = `Our music video: https://youtu.be/${YT_ID}`;
  const ep = (id: string, notes: string) => ({ id, mediaType: 'audio' as const, description: notes });
  const none = { available: false, offsets: [], youtubeChapters: [] };

  function lookupWith(answers: VideoAlignmentResult[]) {
    const state = { now: Date.UTC(2026, 11, 16), fetches: 0, saved: {} as VideoAlignCacheMap };
    const lookup = createVideoLookup({
      loadCache: async () => state.saved,
      saveCache: async (cache) => {
        state.saved = cache;
      },
      fetchAlignment: async () => answers[Math.min(state.fetches++, answers.length - 1)],
      now: () => state.now,
    });
    return { state, lookup };
  }

  it('shows the server\'s video once an answer named one; a declared video at once', () => {
    const plain = ep('a', 'No links.');
    assert.equal(planEpisodeWatchVideo({ episode: plain, isVideo: false, canAskServer: true }).kind, 'none');
    assert.deepEqual(planEpisodeWatchVideo({ episode: plain, isVideo: false, canAskServer: true, serverVideoId: YT_ID }), {
      kind: 'discover',
      fallback: youtube,
      fallbackFromServer: true,
      serverVideoId: YT_ID,
    });
    const declared = ep('a', `Watch: https://youtu.be/${YT_ID_2}`);
    assert.equal(planEpisodeWatchVideo({ episode: declared, isVideo: false, canAskServer: true }).kind, 'youtube');
  });

  it('a show-notes video the feed\'s other episodes name is never offered, also when the server names it', () => {
    const own = ep('a', promo);
    const siblings = [ep('b', promo)];
    assert.equal(planEpisodeWatchVideo({ episode: own, isVideo: false, canAskServer: false }).kind, 'youtube', 'alone, it is its video');
    assert.equal(planEpisodeWatchVideo({ episode: own, siblings, isVideo: false, canAskServer: false }).kind, 'none');
    assert.equal(planEpisodeWatchVideo({ episode: own, siblings, isVideo: false, canAskServer: true, serverVideoId: YT_ID }).kind, 'none');
  });

  it('asks the server in the background once for a public episode with no video, and shows what it names', async () => {
    const { state, lookup } = lookupWith([{ ...none, videoId: YT_ID }]);
    const request = allowedRequest();
    const plan = planEpisodeWatchVideo({ episode: ep('a', 'No links.'), isVideo: false, canAskServer: true });
    await lookup.load();
    assert.equal(shouldAskInBackground({ plan, request, playingVideo: false }, lookup), true);
    await lookup.lookup(request);
    assert.equal(lookup.knownVideoId(request.episodeKey), YT_ID);
    assert.equal(shouldAskInBackground({ plan, request, playingVideo: false }, lookup), false, 'answered on the device now');
    const shown = planEpisodeWatchVideo({ episode: ep('a', 'No links.'), isVideo: false, canAskServer: true, serverVideoId: lookup.knownVideoId(request.episodeKey) });
    assert.equal(shown.kind, 'discover');
    assert.equal(state.fetches, 1);
  });

  it('a miss keeps the item hidden for a day; pending keeps it hidden and is asked again next time', async () => {
    const request = allowedRequest();
    const plan = planEpisodeWatchVideo({ episode: ep('a', 'No links.'), isVideo: false, canAskServer: true });
    const missed = lookupWith([none]);
    await missed.lookup.lookup(request);
    assert.equal(missed.lookup.knownVideoId(request.episodeKey), null);
    assert.equal(shouldAskInBackground({ plan, request, playingVideo: false }, missed.lookup), false, 'a fresh miss');
    const waiting = lookupWith([{ ...none, pending: true }]);
    await waiting.lookup.lookup(request);
    assert.equal(waiting.lookup.knownVideoId(request.episodeKey), null);
    assert.equal(shouldAskInBackground({ plan, request, playingVideo: false }, waiting.lookup), true, 'never kept, so asked next time');
  });

  it('never asks for a private, imported or Archive episode, for a declared video, or while its video plays', async () => {
    const { lookup } = lookupWith([none]);
    await lookup.load();
    const hidden = planEpisodeWatchVideo({ episode: ep('a', 'No links.'), isVideo: false, canAskServer: false });
    assert.equal(shouldAskInBackground({ plan: hidden, request: null, playingVideo: false }, lookup), false);
    const declared = planEpisodeWatchVideo({ episode: ep('a', `https://youtu.be/${YT_ID_2}`), isVideo: false, canAskServer: true });
    assert.equal(shouldAskInBackground({ plan: declared, request: allowedRequest(), playingVideo: false }, lookup), false);
    const playing = planEpisodeWatchVideo({ episode: ep('a', 'No links.'), isVideo: true, canAskServer: true });
    assert.equal(shouldAskInBackground({ plan: playing, request: allowedRequest(), playingVideo: true }, lookup), false);
  });
});

describe('Watch Video: review of fix/video-notes, app side (2026-12-16)', () => {
  const none = { available: false, offsets: [], youtubeChapters: [] };
  const offsets = [
    { audioStartSec: 340, videoStartSec: 300 },
    { audioStartSec: 1245, videoStartSec: 1200 },
  ];
  const promo = `Our music video: https://youtu.be/${YT_ID}`;
  const ep = (id: string, notes: string) => ({ id, mediaType: 'audio' as const, description: notes });

  function lookupWith(answers: VideoAlignmentResult[]) {
    const state = { now: Date.UTC(2026, 11, 16), fetches: 0, saved: {} as VideoAlignCacheMap, asked: [] as VideoAlignRequest[] };
    const lookup = createVideoLookup({
      loadCache: async () => state.saved,
      saveCache: async (cache) => {
        state.saved = cache;
      },
      fetchAlignment: async (request) => {
        state.asked.push(request);
        return answers[Math.min(state.fetches++, answers.length - 1)];
      },
      now: () => state.now,
    });
    return { state, lookup };
  }

  it('Astra F1: an escaped token in a GUID taken from the item link never leaves the device', () => {
    const link = 'https://show.example.com/ep?episode=1&amp;token=demo';
    const guid = deriveFallbackGuid({ link, title: 'Ep 1', pubDate: publicEp.pubDate, mediaUrl: publicEp.mediaUrl });
    assert.equal(guid, link, 'the parser takes the item link as the GUID');
    assert.equal(canRequestVideoAlignment({ episode: { ...publicEp, guid }, podcast: publicPod }).allowed, false);
    const numeric = 'https://show.example.com/ep?episode=1&#38;access_token=demo';
    assert.equal(canRequestVideoAlignment({ episode: { ...publicEp, guid: numeric }, podcast: publicPod }).allowed, false);
  });

  it('Astra F1: a GUID that is the audio address never leaves the device, dated or not (the ads rule)', () => {
    const episode = { ...publicEp, guid: 'https://cdn.example.com/ep1.mp3' };
    assert.equal(canRequestVideoAlignment({ episode, podcast: publicPod }).allowed, false);
  });

  it('Astra F1: the background lookup sends only a feed\'s own GUID, never one equal to the item link', () => {
    const page = 'https://show.example.com/ep/1';
    const linkGuid = { ...publicEp, guid: page, link: page };
    const gate = canRequestVideoAlignment({ episode: linkGuid, podcast: publicPod });
    assert.equal(gate.allowed, true, 'a tap may still send it: the listener asked');
    if (!gate.allowed) return;
    assert.equal(backgroundAlignRequest(linkGuid, gate), null, 'the background lookup never does');
    const own = allowedRequest();
    assert.deepEqual(backgroundAlignRequest({ ...publicEp, link: page }, own), { ...own, discoverOnly: true });
  });

  it('DeepSeek F3: the background request carries discoverOnly; a tap\'s never does', async () => {
    const seen: unknown[] = [];
    const request = allowedRequest();
    await fetchVideoAlignment({ ...request, discoverOnly: true, fetchImpl: fetchReturning({}, 200, seen) });
    await fetchVideoAlignment({ ...request, fetchImpl: fetchReturning({}, 200, seen) });
    assert.deepEqual(seen, [{ ...request, discoverOnly: true }, request]);
  });

  it('DeepSeek F3 / A7: a background answer that names a video unaligned persists as discoveredOnly, and a tap still asks to align', async () => {
    const { state, lookup } = lookupWith([{ ...none, videoId: YT_ID }, { available: true, videoId: YT_ID, offsets, youtubeChapters: [] }]);
    const request = allowedRequest();
    await lookup.lookup({ ...request, discoverOnly: true });
    assert.equal(lookup.knownVideoId(request.episodeKey), YT_ID, 'a known video');
    assert.equal(state.saved[`${request.episodeKey}:auto`]?.videoId, YT_ID, 'persisted across restarts');
    assert.equal(state.saved[`${request.episodeKey}:auto`]?.discoveredOnly, true, 'marked discoveredOnly');
    const tap = await lookup.lookup(request);
    assert.equal(state.fetches, 2, 'the tap still asks the server to align');
    assert.equal(tap.offsets.length, 2);
    assert.equal(state.saved[`${request.episodeKey}:auto`]?.available, true);
    assert.equal(state.saved[`${request.episodeKey}:auto`]?.discoveredOnly, undefined);
  });

  it('DeepSeek F3: a background miss and a background alignment are kept as any answer', async () => {
    const request = allowedRequest();
    const missed = lookupWith([none]);
    await missed.lookup.lookup({ ...request, discoverOnly: true });
    assert.equal(missed.lookup.hasFreshMiss(request.episodeKey), true);
    const aligned = lookupWith([{ available: true, videoId: YT_ID, offsets, youtubeChapters: [] }, none]);
    await aligned.lookup.lookup({ ...request, discoverOnly: true });
    assert.equal((await aligned.lookup.lookup(request)).offsets.length, 2);
    assert.equal(aligned.state.fetches, 1, 'the tap reads the kept alignment');
  });

  it('Neon F1, Carbon F1: a pending answer that names a video makes it known; the item shows', async () => {
    const { lookup } = lookupWith([{ ...none, videoId: YT_ID, pending: true }]);
    const request = allowedRequest();
    await lookup.lookup({ ...request, discoverOnly: true });
    assert.equal(lookup.knownVideoId(request.episodeKey), YT_ID);
    const plan = planEpisodeWatchVideo({ episode: ep('a', 'No links.'), isVideo: false, canAskServer: true });
    assert.equal(shouldAskInBackground({ plan, request, playingVideo: false }, lookup), false);
    const shown = planEpisodeWatchVideo({
      episode: ep('a', 'No links.'),
      isVideo: false,
      canAskServer: true,
      serverVideoId: lookup.knownVideoId(request.episodeKey),
    });
    assert.equal(shown.kind, 'discover');
  });

  it('Astra F10: a pending or failed background answer is not asked again for a while', async () => {
    for (const answer of [{ ...none, pending: true }, { ...none, transientFailure: true }]) {
      const { state, lookup } = lookupWith([answer]);
      const request = allowedRequest();
      const plan = planEpisodeWatchVideo({ episode: ep('a', 'No links.'), isVideo: false, canAskServer: true });
      await lookup.lookup({ ...request, discoverOnly: true });
      assert.equal(shouldAskInBackground({ plan, request, playingVideo: false }, lookup), false);
      state.now += BACKGROUND_RETRY_MS;
      assert.equal(shouldAskInBackground({ plan, request, playingVideo: false }, lookup), true);
    }
  });

  it('Astra F2 / F7: a video only the server named is its call, though other episodes link it (a page\'s own player)', () => {
    const own = ep('a', 'No links.');
    const twice = [ep('b', promo), ep('c', promo)];
    const plan = planEpisodeWatchVideo({ episode: own, siblings: twice, isVideo: false, canAskServer: true, serverVideoId: YT_ID });
    assert.equal(plan.kind, 'discover', 'the server drops shared notes links itself and keeps a page\'s own player');
    const linked = planEpisodeWatchVideo({ episode: ep('a', promo), siblings: twice, isVideo: false, canAskServer: true, serverVideoId: YT_ID });
    assert.equal(linked.kind, 'none', 'its own notes and another episode\'s link it: the show\'s');
  });

  it('Neon F4, Carbon F4: a Spotify episode the feed\'s notes share is no episode\'s video', () => {
    const spotifyLink = `Listen on Spotify: https://open.spotify.com/episode/${SP_ID}`;
    const own = ep('a', spotifyLink);
    assert.equal(planEpisodeWatchVideo({ episode: own, isVideo: false, canAskServer: false }).kind, 'open', 'alone, it is its video');
    assert.equal(planEpisodeWatchVideo({ episode: own, siblings: [ep('b', spotifyLink)], isVideo: false, canAskServer: false }).kind, 'none');
  });

  it('Astra F8: a sibling\'s percent-encoded link to the same video counts', () => {
    const own = ep('a', `Watch: https://youtu.be/${YT_ID}`);
    const escaped = ep('b', `Watch: https://www.youtube.com/watch?v=${YT_ID.slice(0, -1)}%51`);
    assert.equal(planEpisodeWatchVideo({ episode: own, siblings: [escaped], isVideo: false, canAskServer: false }).kind, 'none');
  });

  it('GLM F1, Astra F5: a proposal the server refused as shared is kept, and the item drops that video', async () => {
    const refused = await fetchVideoAlignment({
      ...allowedRequest(),
      videoId: YT_ID,
      fetchImpl: fetchReturning({ available: false, shared: true }),
    });
    assert.equal(refused.shared, true);
    const { lookup } = lookupWith([refused]);
    const request = allowedRequest();
    const answer = await lookup.lookup({ ...request, videoId: YT_ID });
    assert.equal(answer.shared, true);
    assert.deepEqual(lookup.refusedVideoIds(request.episodeKey), [YT_ID]);
    const own = ep('a', promo);
    assert.equal(planEpisodeWatchVideo({ episode: own, isVideo: false, canAskServer: true }).kind, 'youtube');
    const plan = planEpisodeWatchVideo({ episode: own, isVideo: false, canAskServer: true, refusedVideoIds: [YT_ID] });
    assert.equal(plan.kind, 'none');
  });

  it('Astra F13: a discover plan marks a video only the server named', () => {
    const plan = planEpisodeWatchVideo({ episode: ep('a', 'No links.'), isVideo: false, canAskServer: true, serverVideoId: YT_ID });
    assert.equal(plan.kind === 'discover' && plan.fallbackFromServer, true);
    const spotify = ep('a', `https://open.spotify.com/episode/${SP_ID}`);
    const declared = planEpisodeWatchVideo({ episode: spotify, isVideo: false, canAskServer: true });
    assert.equal(declared.kind, 'discover');
    assert.equal(declared.kind === 'discover' && Boolean(declared.fallbackFromServer), false);
  });
});

describe('Watch Video: review of feat/inline-youtube f866ea1 (agy swarm F10, F11)', () => {
  const ep = (id: string, notes: string) => ({ id, mediaType: 'audio' as const, descriptionHtml: notes });

  it('F10: a GUID the parser took from an entity-escaped item link never goes in the background', () => {
    const rawLink = 'https://show.example.com/ep?id=1&#038;ref=rss';
    const episode = { ...publicEp, guid: rawLink, link: 'https://show.example.com/ep?id=1&ref=rss' };
    const gate = canRequestVideoAlignment({ episode, podcast: publicPod });
    assert.equal(gate.allowed, true);
    if (!gate.allowed) return;
    assert.equal(backgroundAlignRequest(episode, gate), null);
  });

  it('F11: a link escaped with a numeric entity, a percent-encoded id or a Spotify embed names its video', () => {
    const sources = (notes: string) =>
      planEpisodeWatchVideo({ episode: ep('a', notes), isVideo: false, canAskServer: false });
    const wp = `<a href="https://www.youtube.com/watch?feature=share&#038;v=${YT_ID}">Watch</a>`;
    assert.deepEqual(sources(wp), { kind: 'youtube', source: youtubeVideoSource(YT_ID), fromNotes: true });
    const escapedPath = `https://youtu.be/${YT_ID.slice(0, -1)}%51`;
    assert.deepEqual(sources(escapedPath), { kind: 'youtube', source: youtubeVideoSource(YT_ID), fromNotes: true });
    const embed = `<iframe src="https://open.spotify.com/embed/episode/${SP_ID}"></iframe> https://open.spotify.com/embed/episode/${SP_ID}`;
    const spotify = sources(embed);
    assert.equal(spotify.kind === 'open' && spotify.source.spotifyEpisodeId, SP_ID);
  });

  it('F11: a sibling linking the same promo through an escaped address makes it the show\'s', () => {
    const own = ep('a', `Watch https://youtu.be/${YT_ID}`);
    const sibling = ep('b', `<a href="https://www.youtube.com/watch?feature=share&#038;v=${YT_ID}">promo</a>`);
    assert.equal(planEpisodeWatchVideo({ episode: own, siblings: [sibling], isVideo: false, canAskServer: false }).kind, 'none');
  });
});

describe('Watch Video: round 2 review of feat/inline-youtube a52d38d, discovery (app side)', () => {
  const none = { available: false, offsets: [], youtubeChapters: [] };
  const ep = (id: string, notes: string, extra: object = {}) => ({ id, mediaType: 'audio' as const, descriptionHtml: notes, ...extra });

  it('Astra F1: a fragment never leaves the device; a GUID with a token in its fragment never leaves at all', () => {
    const feed = { ...publicPod, feedUrl: 'https://feeds.example.com/main.xml#access_token=EXAMPLE' };
    const gate = canRequestVideoAlignment({ episode: publicEp, podcast: feed });
    assert.equal(gate.allowed && gate.feedUrl, 'https://feeds.example.com/main.xml');
    assert.equal(gate.allowed && gate.episodeKey, computeEpisodeKey({ feedUrl: 'https://feeds.example.com/main.xml', guid: publicEp.guid }));
    const guid = 'https://show.example.com/ep/1#access_token=EXAMPLE';
    assert.equal(canRequestVideoAlignment({ episode: { ...publicEp, guid }, podcast: publicPod }).allowed, false);
  });

  it('Carbon F1: thousands of escaped layers are read a few at a time and refused, never recursed', () => {
    const deep = `https://show.example.com/ep?x=1${'&amp;'.repeat(1)}${'amp;'.repeat(3500)}token=1`;
    assert.equal(identifierCarriesToken(deep), true);
    assert.equal(identifierCarriesToken('x'.repeat(3000)), true, 'too long to be an id');
    assert.equal(identifierCarriesToken('urn:show:ep-1'), false);
  });

  it('Carbon F9: an entity-escaped link with spaces around it still reads as the link', () => {
    const page = 'https://show.example.com/ep1';
    const gate = canRequestVideoAlignment({ episode: { ...publicEp, guid: page }, podcast: publicPod });
    if (!gate.allowed) throw new Error('allowed');
    assert.equal(backgroundAlignRequest({ guid: `&#10;${page}&#10;`, link: page }, gate), null);
  });

  it('Astra F17: a video the server refused is no source, declared or not', () => {
    const declared = ep('a', 'No links.', { contentLinks: [{ href: `https://youtu.be/${YT_ID}`, label: 'Watch' }] });
    assert.equal(planEpisodeWatchVideo({ episode: declared, isVideo: false, canAskServer: true }).kind, 'youtube');
    assert.equal(planEpisodeWatchVideo({ episode: declared, isVideo: false, canAskServer: true, refusedVideoIds: [YT_ID] }).kind, 'none');
  });

  it('Astra F18: a sibling\'s Spotify embed without its scheme, or an app link, counts as the same episode', () => {
    const own = ep('a', `Listen: https://open.spotify.com/episode/${SP_ID}`);
    for (const notes of [`<iframe src="//open.spotify.com/embed/episode/${SP_ID}"></iframe>`, `Open spotify:episode:${SP_ID}`]) {
      assert.equal(planEpisodeWatchVideo({ episode: own, siblings: [ep('b', notes)], isVideo: false, canAskServer: false }).kind, 'none', notes);
    }
  });

  it('Astra F14: a YouTube plan only the notes name says so; a declared one does not', () => {
    const notes = planEpisodeWatchVideo({ episode: ep('a', `https://youtu.be/${YT_ID}`), isVideo: false, canAskServer: true });
    assert.equal(notes.kind === 'youtube' && notes.fromNotes, true);
    const declared = ep('a', `https://youtu.be/${YT_ID}`, { contentLinks: [{ href: `https://youtu.be/${YT_ID}`, label: 'Watch' }] });
    const plan = planEpisodeWatchVideo({ episode: declared, isVideo: false, canAskServer: true });
    assert.equal(plan.kind === 'youtube' && Boolean(plan.fromNotes), false);
  });

  it('Astra F21: background questions for one episode share one request and reserve the retry', async () => {
    let fetches = 0;
    let release: (value: VideoAlignmentResult) => void = () => {};
    const lookup = createVideoLookup({
      loadCache: async () => ({}),
      saveCache: async () => {},
      fetchAlignment: () => {
        fetches += 1;
        return new Promise<VideoAlignmentResult>((resolve) => {
          release = resolve;
        });
      },
      now: () => Date.UTC(2026, 11, 16),
    });
    const request = { ...allowedRequest(), discoverOnly: true as const };
    const first = lookup.lookup(request);
    const second = lookup.lookup(request);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(lookup.askedRecently(request.episodeKey), true, 'reserved while it is out');
    release({ ...none, pending: true });
    await Promise.all([first, second]);
    assert.equal(fetches, 1);
  });
});

describe('Watch Video v2: early foreground-play lookup & round 1 fixes', () => {
  const now = Date.UTC(2026, 11, 17);
  const ep = { ...publicEp, mediaType: 'audio' as const, descriptionHtml: 'Show notes without links.' };
  const offsets = [
    { audioStartSec: 340, videoStartSec: 300 },
    { audioStartSec: 1245, videoStartSec: 1200 },
  ];

  it('starts a quiet discoverOnly lookup on foreground Play once per episode and dedupes with player open', async () => {
    let loadCalls = 0;
    const sent: VideoAlignRequest[] = [];
    let releaseFetch: (value: VideoAlignmentResult) => void = () => {};
    const lookup = createVideoLookup({
      loadCache: async () => {
        loadCalls += 1;
        return {};
      },
      saveCache: async () => {},
      fetchAlignment: (request) => {
        sent.push(request);
        return new Promise<VideoAlignmentResult>((resolve) => {
          releaseFetch = resolve;
        });
      },
      now: () => now,
    });
    let notifications = 0;
    const unsubscribe = lookup.subscribe(() => {
      notifications += 1;
    });
    assert.equal(lookup.isLoaded(), false);

    const snap = () => ({ episode: ep, podcast: publicPod, isVideo: false });
    const first = requestBackgroundVideoLookup(
      { readCurrent: snap, isForeground: () => true },
      lookup
    );
    const duplicatePlay = requestBackgroundVideoLookup(
      { readCurrent: snap, isForeground: () => true },
      lookup
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(loadCalls, 1, 'concurrent loads share one SQLite read');
    assert.equal(lookup.isLoaded(), true);
    assert.equal(sent.length, 1, 'only one server lookup starts');
    assert.equal(sent[0].discoverOnly, true, 'never starts paid alignment work');

    // Player opens while the foreground-play lookup is still in flight: rejoins the same promise.
    const request = sent[0];
    assert.equal(lookup.isAsking(request.episodeKey), true);
    assert.equal(
      shouldAskInBackground({ plan: { kind: 'none' }, request, playingVideo: false }, lookup),
      true
    );
    const playerJoin = lookup.lookup(request);
    assert.equal(sent.length, 1, 'rejoining never sends a second HTTP request');

    releaseFetch({ available: false, videoId: YT_ID, offsets: [], youtubeChapters: [] });
    const [startedFirst, startedSecond] = await Promise.all([first, duplicatePlay, playerJoin]);
    assert.equal(startedFirst, true);
    assert.equal(startedSecond, false);
    assert.equal(lookup.knownVideoId(request.episodeKey), YT_ID);
    assert.equal(notifications, 2, 'notified on load and on answer');

    // A later Play for the same episode sees the cached video and sends nothing.
    const third = await requestBackgroundVideoLookup(
      { readCurrent: snap, isForeground: () => true },
      lookup
    );
    assert.equal(third, false);
    assert.equal(sent.length, 1);
    unsubscribe();
  });

  it('never asks in the background, if backgrounded during load, for video playback, or for private feeds', async () => {
    let fetches = 0;
    let releaseCache: (cache: VideoAlignCacheMap) => void = () => {};
    let foreground = false;
    const lookup = createVideoLookup({
      loadCache: () => new Promise<VideoAlignCacheMap>((resolve) => { releaseCache = resolve; }),
      saveCache: async () => {},
      fetchAlignment: async () => {
        fetches += 1;
        return { available: false, videoId: YT_ID, offsets: [], youtubeChapters: [] };
      },
      now: () => now,
    });

    // Background auto-advance / lock screen: returns immediately before touching cache or network.
    assert.equal(
      await requestBackgroundVideoLookup(
        { readCurrent: () => ({ episode: ep, podcast: publicPod, isVideo: false }), isForeground: () => false },
        lookup
      ),
      false
    );
    // Private / auth / local-network / imported / link-GUID / Archive feeds: rejected before cache or network.
    const sessionArchiveEp = {
      ...ep,
      id: archivePlaybackEpisodeId('0'.repeat(64)),
      mediaUrl: 'https://api.spruceapp.fm/archive/signed?token=secret',
    };
    // Real restored copy keeps a public https mediaUrl and carries the restored-copy GUID prefix (DeepSeek F2).
    const restoredEp = {
      ...ep,
      guid: restoredEpisodeGuid('a'.repeat(64)),
    };
    for (const [label, episode, podcast] of [
      ['private auth feed', ep, { ...publicPod, settings: { username: 'u', hasPassword: true } }],
      ['local network feed', ep, { ...publicPod, feedUrl: 'https://nas.local/feed.xml' }],
      ['imported media', ep, { ...publicPod, isImportedMedia: true }],
      ['token media URL', { ...ep, mediaUrl: 'https://cdn.example.com/ep1.mp3?token=secret' }, publicPod],
      ['link-derived GUID', { ...ep, guid: 'https://show.example.com/ep1', link: 'https://show.example.com/ep1' }, publicPod],
      ['session-only Archive episode', sessionArchiveEp, publicPod],
      ['restored Archive copy', restoredEp, publicPod],
    ] as const) {
      assert.equal(
        await requestBackgroundVideoLookup(
          { readCurrent: () => ({ episode, podcast, isVideo: false }), isForeground: () => true },
          lookup
        ),
        false,
        label
      );
    }
    // Already playing feed video: rejected.
    assert.equal(
      await requestBackgroundVideoLookup(
        { readCurrent: () => ({ episode: ep, podcast: publicPod, isVideo: true }), isForeground: () => true },
        lookup
      ),
      false
    );

    // App goes to background while cache is loading: aborts before calling the server.
    foreground = true;
    const aborted = requestBackgroundVideoLookup(
      { readCurrent: () => ({ episode: ep, podcast: publicPod, isVideo: false }), isForeground: () => foreground },
      lookup
    );
    foreground = false;
    releaseCache({});
    assert.equal(await aborted, false);
    assert.equal(fetches, 0);
  });

  it('item 2 (Astra F1): re-checks live listing/privacy eligibility after awaiting cache load', async () => {
    const tokenFeed = 'https://rss2.flightcast.com/xmsftuzjjykcmqwolaqn6mdn';
    const tokenPod = { ...publicPod, feedUrl: tokenFeed };
    let fetches = 0;
    let releaseCache: (cache: VideoAlignCacheMap) => void = () => {};
    const lookup = createVideoLookup({
      loadCache: () => new Promise<VideoAlignCacheMap>((resolve) => { releaseCache = resolve; }),
      saveCache: async () => {},
      fetchAlignment: async () => {
        fetches += 1;
        return { available: false, videoId: YT_ID, offsets: [], youtubeChapters: [] };
      },
      now: () => now,
    });

    try {
      // Initially public via Podcast Index listing.
      setListedFeedAddresses([tokenFeed]);
      const pending = requestBackgroundVideoLookup(
        { readCurrent: () => ({ episode: ep, podcast: tokenPod, isVideo: false }), isForeground: () => true },
        lookup
      );
      // Listing refresh removes the feed before cache load finishes.
      setListedFeedAddresses([]);
      releaseCache({});
      assert.equal(await pending, false);
      assert.equal(fetches, 0, 'delisted token-shaped feed must never be sent after cache load');
    } finally {
      setListedFeedAddresses([]);
    }
  });

  it('item 3 (GLM F1, DeepSeek F2, Astra F8): failed or pending play-time lookup does not consume player open-time retry', async () => {
    let fetches = 0;
    const answers: VideoAlignmentResult[] = [
      { available: false, offsets: [], youtubeChapters: [], transientFailure: true },
      { available: false, videoId: YT_ID, offsets: [], youtubeChapters: [] },
    ];
    const lookup = createVideoLookup({
      loadCache: async () => ({}),
      saveCache: async () => {},
      fetchAlignment: async () => answers[Math.min(fetches++, answers.length - 1)],
      now: () => now,
    });
    const gate = canRequestVideoAlignment({ episode: ep, podcast: publicPod });
    assert.equal(gate.allowed, true);
    if (!gate.allowed) return;
    const req = backgroundAlignRequest(ep, gate)!;

    // Offline play-time lookup fails transiently.
    const started = await requestBackgroundVideoLookup(
      { readCurrent: () => ({ episode: ep, podcast: publicPod, isVideo: false }), isForeground: () => true },
      lookup
    );
    assert.equal(started, true);
    assert.equal(fetches, 1);
    assert.equal(lookup.askedRecently(req.episodeKey), false, 'play-time failure must not consume retry cooldown');
    assert.equal(
      shouldAskInBackground({ plan: { kind: 'none' }, request: req, playingVideo: false }, lookup),
      true,
      'player screen still asks on open after connectivity returns'
    );

    // Player opens once back online and gets the video.
    await lookup.lookup(req);
    assert.equal(fetches, 2);
    assert.equal(lookup.knownVideoId(req.episodeKey), YT_ID);
  });

  it('item 3: player joining an in-flight play-time discovery upgrades retry reservation', async () => {
    let releaseFetch: (value: VideoAlignmentResult) => void = () => {};
    const lookup = createVideoLookup({
      loadCache: async () => ({}),
      saveCache: async () => {},
      fetchAlignment: () =>
        new Promise<VideoAlignmentResult>((resolve) => {
          releaseFetch = resolve;
        }),
      now: () => now,
    });
    const gate = canRequestVideoAlignment({ episode: ep, podcast: publicPod });
    assert.equal(gate.allowed, true);
    if (!gate.allowed) return;
    const req = backgroundAlignRequest(ep, gate)!;

    const warm = requestBackgroundVideoLookup(
      { readCurrent: () => ({ episode: ep, podcast: publicPod, isVideo: false }), isForeground: () => true },
      lookup
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(lookup.askedRecently(req.episodeKey), false, 'play-time alone did not reserve retry');

    // Player opens while in flight and joins: now retry cooldown is reserved like main.
    const join = lookup.lookup(req);
    assert.equal(lookup.askedRecently(req.episodeKey), true);
    releaseFetch({ available: false, offsets: [], youtubeChapters: [], transientFailure: true });
    await Promise.all([warm, join]);
    assert.equal(lookup.askedRecently(req.episodeKey), true);
  });

  it('item 4 (Carbon F3, Astra F10): transient loadCache failure never latches empty cache or overwrites disk', async () => {
    let failNextLoad = true;
    let loadCalls = 0;
    let saveCalls = 0;
    const persistedKey = computeEpisodeKey({ feedUrl: publicPod.feedUrl, guid: 'persisted-ep' });
    let disk: VideoAlignCacheMap = {
      [`${persistedKey}:auto`]: {
        available: true,
        videoId: YT_ID_2,
        offsets,
        youtubeChapters: [],
        cachedAt: now,
      },
    };
    const lookup = createVideoLookup({
      loadCache: async () => {
        loadCalls += 1;
        if (failNextLoad) throw new Error('SQLite busy');
        return disk;
      },
      saveCache: async (next) => {
        saveCalls += 1;
        disk = next;
      },
      fetchAlignment: async () => ({ available: false, offsets: [], youtubeChapters: [] }),
      now: () => now,
    });

    // Startup read fails transiently: must NOT latch isLoaded() or allow saveCache().
    await lookup.load();
    assert.equal(lookup.isLoaded(), false);
    assert.equal(loadCalls, 1);

    // An unrelated lookup while disk is still unread runs in memory but MUST NOT overwrite disk.
    const req = allowedRequest();
    await lookup.lookup({ ...req, discoverOnly: true });
    assert.equal(saveCalls, 0, 'must never overwrite persisted disk cache before a clean load');
    assert.equal(disk[`${persistedKey}:auto`]?.videoId, YT_ID_2);

    // Next load succeeds: retries disk read, merges in-memory entries, preserves disk answers, and marks loaded.
    failNextLoad = false;
    await lookup.load();
    assert.equal(lookup.isLoaded(), true);
    assert.equal(lookup.knownVideoId(persistedKey), YT_ID_2);
    assert.equal(lookup.hasFreshMiss(req.episodeKey), true);
  });

  it('item 5 (Astra F6, Neon F2): short-circuits before scanning siblings and skips siblings when episode notes have no links', async () => {
    let siblingScans = 0;
    const lookup = createVideoLookup({
      loadCache: async () => ({}),
      saveCache: async () => {},
      fetchAlignment: async () => ({ available: false, offsets: [], youtubeChapters: [] }),
      now: () => now,
    });

    // Episode with no video links in notes: never calls siblings().
    const started = await requestBackgroundVideoLookup(
      {
        readCurrent: () => ({
          episode: ep,
          podcast: publicPod,
          isVideo: false,
          siblings: () => {
            siblingScans += 1;
            return [];
          },
        }),
        isForeground: () => true,
      },
      lookup
    );
    assert.equal(started, true);
    assert.equal(siblingScans, 0, 'siblings() is skipped when episode notes have no video links');

    // Second Play on the same (now cached-miss) episode with notes links: short-circuits BEFORE siblings().
    const withNotesLink = { ...ep, description: `Watch https://youtu.be/${YT_ID}` };
    const second = await requestBackgroundVideoLookup(
      {
        readCurrent: () => ({
          episode: withNotesLink,
          podcast: publicPod,
          isVideo: false,
          siblings: () => {
            siblingScans += 1;
            return [];
          },
        }),
        isForeground: () => true,
      },
      lookup
    );
    assert.equal(second, false);
    assert.equal(siblingScans, 0, 'already-missed episode short-circuits before scanning siblings');
  });

  it('item 6 (Astra F9): unrelated episode eviction from 200-entry cache retains fresh knownVideoId for episode A', async () => {
    let clock = now;
    const reqA = allowedRequest();
    const initial: VideoAlignCacheMap = {
      [`${reqA.episodeKey}:auto`]: {
        available: true,
        videoId: YT_ID,
        offsets,
        youtubeChapters: [],
        cachedAt: now,
      },
    };
    for (let i = 1; i < MAX_CACHED_ALIGN_ENTRIES; i += 1) {
      const k = computeEpisodeKey({ feedUrl: publicPod.feedUrl, guid: `filler-${i}` });
      initial[`${k}:auto`] = {
        available: false,
        offsets: [],
        youtubeChapters: [],
        cachedAt: now + i,
      };
    }
    const lookup = createVideoLookup({
      loadCache: async () => initial,
      saveCache: async () => {},
      fetchAlignment: async () => ({ available: false, offsets: [], youtubeChapters: [] }),
      now: () => clock,
    });
    await lookup.load();
    assert.equal(lookup.knownVideoId(reqA.episodeKey), YT_ID);

    // Unrelated episode B returns a miss and pushes oldest entry A out of the 200-entry disk map.
    clock = now + 10_000;
    const keyB = computeEpisodeKey({ feedUrl: publicPod.feedUrl, guid: 'unrelated-b' });
    await lookup.lookup({ episodeKey: keyB, feedUrl: publicPod.feedUrl, guid: 'unrelated-b', discoverOnly: true });

    // A's fresh video knowledge survives the unrelated eviction so A's Video tab stays intact!
    assert.equal(lookup.knownVideoId(reqA.episodeKey), YT_ID);

    // Expiry still clears it after FOUND_ALIGN_TTL_MS.
    clock = now + FOUND_ALIGN_TTL_MS + 1;
    assert.equal(lookup.knownVideoId(reqA.episodeKey), null);
  });

  it('item 7 (Astra F5): slow discoverOnly response never overwrites a Watch Video tap alignment on the same auto key', async () => {
    let releaseDiscover: (v: VideoAlignmentResult) => void = () => {};
    let releaseTap: (v: VideoAlignmentResult) => void = () => {};
    const lookup = createVideoLookup({
      loadCache: async () => ({}),
      saveCache: async () => {},
      fetchAlignment: (request) =>
        new Promise<VideoAlignmentResult>((resolve) => {
          if (request.discoverOnly) releaseDiscover = resolve;
          else releaseTap = resolve;
        }),
      now: () => now,
    });
    const req = allowedRequest();

    // Play starts discoverOnly first, then a Watch Video tap starts a full alignment request.
    const discoverPromise = lookup.lookup({ ...req, discoverOnly: true }, { reserveRetry: false });
    await new Promise((resolve) => setImmediate(resolve));
    const tapPromise = lookup.lookup(req);
    await new Promise((resolve) => setImmediate(resolve));

    // Tap resolves with full alignment first; older discoverOnly settles later with a miss.
    releaseTap({ available: true, videoId: YT_ID, offsets, youtubeChapters: [] });
    const tapAnswer = await tapPromise;
    assert.equal(tapAnswer.videoId, YT_ID);
    assert.equal(tapAnswer.offsets.length, 2);

    releaseDiscover({ available: false, offsets: [], youtubeChapters: [] });
    await discoverPromise;

    assert.equal(lookup.knownVideoId(req.episodeKey), YT_ID, 'late discoverOnly miss must not clobber alignment');
    assert.equal(lookup.hasFreshMiss(req.episodeKey), false);
    const cached = await lookup.lookup(req);
    assert.equal(cached.offsets.length, 2, 'subsequent lookup still reads the aligned offsets');
  });

  it('item 8 (Astra F4): play-time discovery sends strictly { episodeKey, feedUrl, guid, discoverOnly } with no media/Archive URL', async () => {
    const sentBodies: unknown[] = [];
    const gate = canRequestVideoAlignment({ episode: ep, podcast: publicPod });
    assert.equal(gate.allowed, true);
    if (!gate.allowed) return;
    const req = backgroundAlignRequest(ep, gate)!;
    await fetchVideoAlignment({ ...req, fetchImpl: fetchReturning({}, 200, sentBodies) });
    assert.deepEqual(sentBodies, [
      { episodeKey: req.episodeKey, feedUrl: req.feedUrl, guid: req.guid, discoverOnly: true },
    ]);
  });

  it('items 1, 5, 9: only in-app Play/Resume taps opt into warmVideoLookup; CarPlay, shortcuts, and auto-advance never do', () => {
    const root = path.resolve(__dirname, '../../..');
    const store = fs.readFileSync(path.join(root, 'src/store/usePineStore.ts'), 'utf8');
    const hook = fs.readFileSync(path.join(root, 'src/components/useWatchVideoAction.ts'), 'utf8');
    const layout = fs.readFileSync(path.join(root, 'src/app/_layout.tsx'), 'utf8');
    const carplay = fs.readFileSync(path.join(root, 'src/engine/carplay/carplayBridge.ts'), 'utf8');

    // Store defers warm lookup off the Play/Resume commit via setTimeout(..., 0) and gates on explicit opt-in.
    assert.match(store, /const scheduleVideoLookupWarm = \(episodeId: string\) => \{[\s\S]{0,400}setTimeout\(/);
    assert.match(store, /if \(options\?\.warmVideoLookup === true && !options\?\.automatic\) \{\s*scheduleVideoLookupWarm\(episodeId\);/);
    // Item 9: completed-download local switch on in-app Resume warms when committed playing.
    assert.match(
      store,
      /const switchResult = await trySwitchCurrentToLocalFile\(targetResumePosMs, true\);[\s\S]{0,300}options\?\.warmVideoLookup[\s\S]{0,220}scheduleVideoLookupWarm\(epId\);/
    );
    // CarPlay and _layout shortcuts NEVER opt into warmVideoLookup.
    assert.doesNotMatch(carplay, /warmVideoLookup/);
    assert.doesNotMatch(layout, /warmVideoLookup/);
    // In-app UI Play/Resume surfaces opt into warmVideoLookup.
    for (const rel of [
      'src/app/podcast/[id].tsx',
      'src/app/playlist/[id].tsx',
      'src/app/(tabs)/downloads.tsx',
      'src/app/episode/[id].tsx',
      'src/app/storage.tsx',
      'src/components/MiniPlayerBar.tsx',
      'src/components/EpisodeActionSheet.tsx',
      'src/app/note/[id].tsx',
    ]) {
      const src = fs.readFileSync(path.join(root, rel), 'utf8');
      assert.match(src, /warmVideoLookup:\s*true/, `${rel} should opt in on UI Play/Resume`);
    }
    assert.match(hook, /useSyncExternalStore\(videoLookup\.subscribe, videoLookup\.getVersion\)/);
    assert.match(hook, /const lookupLoaded = videoLookup\.isLoaded\(\);/);
    assert.match(hook, /beforeFetch:\s*\(\) => canDispatchToServer\(background\.episodeKey, \{ background: true \}\)/);
    assert.match(hook, /beforeFetch:\s*\(\) =>[\s\S]{0,120}canDispatchToServer\(lookupRequest\.episodeKey/);
    assert.match(layout, /sharedVideoLookup\.load\(\)\.catch/);
  });
});

describe('Watch Video v2: review round 2 fixes', () => {
  const now = Date.UTC(2026, 11, 17);
  const ep = { ...publicEp, mediaType: 'audio' as const, descriptionHtml: 'Show notes without links.' };
  const offsets = [
    { audioStartSec: 340, videoStartSec: 300 },
    { audioStartSec: 1245, videoStartSec: 1200 },
  ];

  it('r2 item 1 (Astra F1, Neon F1): failed cache load stops play-time warm-up immediately with no second load or fetch', async () => {
    let loadCalls = 0;
    let fetches = 0;
    const lookup = createVideoLookup({
      loadCache: async () => {
        loadCalls += 1;
        throw new Error('SQLite busy');
      },
      saveCache: async () => {},
      fetchAlignment: async () => {
        fetches += 1;
        return { available: false, videoId: YT_ID, offsets: [], youtubeChapters: [] };
      },
      now: () => now,
    });

    const started = await requestBackgroundVideoLookup(
      { readCurrent: () => ({ episode: ep, podcast: publicPod, isVideo: false }), isForeground: () => true },
      lookup
    );
    assert.equal(started, false);
    assert.equal(loadCalls, 1, 'awaits the single shared load() and never starts a second load in ask()');
    assert.equal(fetches, 0, 'never hits the server after a failed cache read');
    assert.equal(lookup.isLoaded(), false);
  });

  it('r2 item 1: beforeFetch blocks server dispatch when foreground/eligibility flips right before fetch and rolls back retry reservation', async () => {
    let fetches = 0;
    let releaseLoad: (cache: VideoAlignCacheMap) => void = () => {};
    let authorized = true;
    const lookup = createVideoLookup({
      loadCache: () =>
        new Promise<VideoAlignCacheMap>((resolve) => {
          releaseLoad = resolve;
        }),
      saveCache: async () => {},
      fetchAlignment: async () => {
        fetches += 1;
        return { available: false, videoId: YT_ID, offsets: [], youtubeChapters: [] };
      },
      now: () => now,
    });
    const req = { ...allowedRequest(), discoverOnly: true as const };

    const pending = lookup.lookup(req, { beforeFetch: () => authorized });
    // App backgrounds or feed becomes private before load() settles.
    authorized = false;
    releaseLoad({});
    const answer = await pending;
    assert.equal(fetches, 0, 'beforeFetch stopped dispatch immediately before fetchAlignment');
    assert.equal(answer.retryLater, true);
    assert.equal(lookup.askedRecently(req.episodeKey), false, 'aborted beforeFetch must not consume retry cooldown');
    assert.equal(lookup.warmedRecently(req.episodeKey), false);
  });

  it('r2 item 2 (DeepSeek F1, Astra F6, Carbon F2): failed read keeps answersLoaded false, protects disk alignments on merge, and flushes learned entries on recovery', async () => {
    let failLoad = true;
    let saveCalls = 0;
    const reqA = allowedRequest();
    const epBKey = computeEpisodeKey({ feedUrl: publicPod.feedUrl, guid: 'ep-b' });
    const reqB: VideoAlignRequest = { episodeKey: epBKey, feedUrl: publicPod.feedUrl, guid: 'ep-b' };

    // Disk already holds a fresh aligned answer for episode A.
    let disk: VideoAlignCacheMap = {
      [`${reqA.episodeKey}:auto`]: {
        available: true,
        videoId: YT_ID,
        offsets,
        youtubeChapters: [],
        cachedAt: now,
      },
    };
    const lookup = createVideoLookup({
      loadCache: async () => {
        if (failLoad) throw new Error('SQLite busy');
        return { ...disk };
      },
      saveCache: async (next) => {
        saveCalls += 1;
        disk = { ...next };
      },
      fetchAlignment: async (request) =>
        request.episodeKey === reqB.episodeKey
          ? { available: true, videoId: YT_ID_2, offsets, youtubeChapters: [] }
          : { available: false, offsets: [], youtubeChapters: [] },
      now: () => now,
    });

    await lookup.load();
    assert.equal(lookup.isLoaded(), false, 'failed load never reports loaded');

    // While disk is unread: episode A gets a miss in memory and episode B learns an alignment in memory.
    await lookup.lookup(reqA);
    await lookup.lookup(reqB);
    assert.equal(saveCalls, 0, 'never writes over disk before a successful read');
    assert.equal(lookup.knownVideoId(reqB.episodeKey), YT_ID_2, 'in-memory answer stays readable immediately');

    // Disk recovers: fresh disk alignment for A beats the in-memory miss (Astra F6), AND newly learned B flushes to disk (Carbon F2).
    failLoad = false;
    await lookup.load();
    assert.equal(lookup.isLoaded(), true);
    assert.equal(lookup.knownVideoId(reqA.episodeKey), YT_ID, 'fresh disk alignment survives in-memory miss');
    assert.equal(lookup.hasFreshMiss(reqA.episodeKey), false);
    assert.equal(lookup.knownVideoId(reqB.episodeKey), YT_ID_2);
    assert.equal(saveCalls, 1, 'learned in-memory answers flush once disk recovers');
    assert.equal(disk[`${reqA.episodeKey}:auto`]?.available, true);
    assert.equal(disk[`${reqB.episodeKey}:auto`]?.videoId, YT_ID_2);
  });

  it('r2 item 3 (Neon F2, Astra F11): play-time warm-up cools down for BACKGROUND_RETRY_MS across Pause/Resume while preserving player open-time retry', async () => {
    let clock = now;
    let fetches = 0;
    const lookup = createVideoLookup({
      loadCache: async () => ({}),
      saveCache: async () => {},
      fetchAlignment: async () => {
        fetches += 1;
        if (fetches === 1) return { available: false, offsets: [], youtubeChapters: [], pending: true };
        return { available: false, videoId: YT_ID, offsets: [], youtubeChapters: [] };
      },
      now: () => clock,
    });
    const gate = canRequestVideoAlignment({ episode: ep, podcast: publicPod });
    assert.equal(gate.allowed, true);
    if (!gate.allowed) return;
    const req = backgroundAlignRequest(ep, gate)!;
    const snap = () => ({ episode: ep, podcast: publicPod, isVideo: false });

    // First Play gets pending -> sets play-time cooldown, leaves player open-time cooldown untouched.
    assert.equal(await requestBackgroundVideoLookup({ readCurrent: snap, isForeground: () => true }, lookup), true);
    assert.equal(fetches, 1);
    assert.equal(lookup.warmedRecently(req.episodeKey), true);
    assert.equal(lookup.askedRecently(req.episodeKey), false);

    // Repeated Pause/Resume taps within BACKGROUND_RETRY_MS do NOT re-query.
    for (let i = 0; i < 4; i += 1) {
      clock += 30_000;
      assert.equal(await requestBackgroundVideoLookup({ readCurrent: snap, isForeground: () => true }, lookup), false);
    }
    assert.equal(fetches, 1, 'repeated resumes must respect play-time cooldown');

    // Player open-time ask is STILL allowed immediately (does not check play-time cooldown).
    assert.equal(shouldAskInBackground({ plan: { kind: 'none' }, request: req, playingVideo: false }, lookup), true);
    await lookup.lookup(req);
    assert.equal(fetches, 2);
    assert.equal(lookup.knownVideoId(req.episodeKey), YT_ID);
  });

  it('r2 item 3: play-time warm-up respects definite misses and shared-video refusals identically to main open-time', async () => {
    const req = allowedRequest();
    let fetches = 0;
    const lookup = createVideoLookup({
      loadCache: async () => ({
        [`${req.episodeKey}:${YT_ID}`]: {
          available: false,
          shared: true,
          offsets: [],
          youtubeChapters: [],
          cachedAt: now,
        },
        [`${req.episodeKey}:auto`]: {
          available: false,
          offsets: [],
          youtubeChapters: [],
          cachedAt: now,
        },
      }),
      saveCache: async () => {},
      fetchAlignment: async () => {
        fetches += 1;
        return { available: false, offsets: [], youtubeChapters: [] };
      },
      now: () => now,
    });
    const withRefusedLink = { ...ep, description: `Watch https://youtu.be/${YT_ID}` };
    const started = await requestBackgroundVideoLookup(
      { readCurrent: () => ({ episode: withRefusedLink, podcast: publicPod, isVideo: false }), isForeground: () => true },
      lookup
    );
    assert.equal(started, false);
    assert.equal(fetches, 0);
  });

  it('r2 item 4 (Astra F9): useWatchVideoAction surfaces in-memory known videos immediately on render 1 without gating on lookupLoaded', () => {
    const root = path.resolve(__dirname, '../../..');
    const hook = fs.readFileSync(path.join(root, 'src/components/useWatchVideoAction.ts'), 'utf8');
    assert.doesNotMatch(hook, /loadAttempted/);
    assert.match(hook, /const lookupLoaded = videoLookup\.isLoaded\(\);/);
    assert.match(hook, /const serverVideoId = eligibility\.allowed \? videoLookup\.knownVideoId\(eligibility\.episodeKey\) : null;/);
    assert.match(hook, /const refused = eligibility\.allowed \? videoLookup\.refusedVideoIds\(eligibility\.episodeKey\)\.join\(','\) : '';/);
  });

  it('final check (Neon F1, F2; Carbon F1, F2): settles tab freeze on failed read, retries load on episode/foreground change, and guards Watch Video taps against backgrounding', () => {
    const root = path.resolve(__dirname, '../../..');
    const hook = fs.readFileSync(path.join(root, 'src/components/useWatchVideoAction.ts'), 'utf8');
    // Neon F1 + Carbon F2: freeze tab once mount load settles, while keeping lookupLoaded strictly isLoaded().
    assert.match(hook, /const \[loadSettled, setLoadSettled\] = useState\(\(\) => videoLookup\.isLoaded\(\)\);/);
    assert.match(hook, /answersLoaded: lookupLoaded \|\| loadSettled,/);
    assert.match(hook, /if \(!lookupLoaded \|\| !screenActive\) return;/);
    // Neon F2: retry disk load on episode change or foreground return while unread (never when backgrounding after settle).
    assert.match(hook, /if \(loadSettledRef\.current && !screenActive\) return;/);
    assert.match(hook, /videoLookup\s*\.load\(\)[\s\S]{0,180}setLoadSettled\(true\);[\s\S]{0,120}\[episodeId, screenActive\]/);
    // Carbon F1: direct AppState !== 'background' check in holds and openInline so aborted taps never pause or launch unseen.
    assert.match(hook, /holds: \(\) => claims\.holds\(ticket\) && screenRef\.current\.shown && AppState\.currentState !== 'background',/);
    assert.match(hook, /openInline: async \(launch\) => \{\s*\/\/[^\n]*\n\s*if \(!claims\.holds\(ticket\) \|\| !screenRef\.current\.shown \|\| AppState\.currentState === 'background'\) \{\s*return true;/);
  });

  it('final check (Neon F3): a joined caller\'s passing beforeFetch still dispatches when the first caller\'s predicate turns false', async () => {
    let fetches = 0;
    let releaseLoad: (cache: VideoAlignCacheMap) => void = () => {};
    let warmAllowed = true;
    let playerAllowed = true;
    const lookup = createVideoLookup({
      loadCache: () =>
        new Promise<VideoAlignCacheMap>((resolve) => {
          releaseLoad = resolve;
        }),
      saveCache: async () => {},
      fetchAlignment: async () => {
        fetches += 1;
        return { available: false, videoId: YT_ID, offsets: [], youtubeChapters: [] };
      },
      now: () => now,
    });
    const req = { ...allowedRequest(), discoverOnly: true as const };

    // Play-time warm-up starts first, then playback pauses (warmAllowed -> false) while active player joins.
    const warmPromise = lookup.lookup(req, { reserveRetry: false, beforeFetch: () => warmAllowed });
    warmAllowed = false;
    const playerPromise = lookup.lookup(req, { beforeFetch: () => playerAllowed });

    releaseLoad({});
    const [warmRes, playerRes] = await Promise.all([warmPromise, playerPromise]);
    assert.equal(fetches, 1, 'player caller authorized dispatch even though warm-up caller paused');
    assert.equal(warmRes.videoId, YT_ID);
    assert.equal(playerRes.videoId, YT_ID);

    // When ALL joined callers return false, dispatch still aborts and rolls back unanswered.
    const req2: VideoAlignRequest = {
      episodeKey: computeEpisodeKey({ feedUrl: publicPod.feedUrl, guid: 'ep-both-denied' }),
      feedUrl: publicPod.feedUrl,
      guid: 'ep-both-denied',
      discoverOnly: true,
    };
    const p1 = lookup.lookup(req2, { reserveRetry: false, beforeFetch: () => false });
    const p2 = lookup.lookup(req2, { beforeFetch: () => false });
    await Promise.all([p1, p2]);
    assert.equal(fetches, 1, 'no fetch when every joined caller declines');
    assert.equal(lookup.askedRecently(req2.episodeKey), false, 'aborted joined call rolls back retry reservation');
  });
});

describe('Watch Video A7: explicit-tap dedupe, persisted discoverOnly hits, 90d/1000 cache, and 14d show miss cooldown', () => {
  const baseNow = Date.UTC(2026, 11, 20);
  const offsets = [
    { audioStartSec: 340, videoStartSec: 300 },
    { audioStartSec: 1245, videoStartSec: 1200 },
  ];
  const makeRequest = (guid: string, feedUrl = publicPod.feedUrl, videoId?: string): VideoAlignRequest => ({
    episodeKey: computeEpisodeKey({ feedUrl, guid }),
    feedUrl,
    guid,
    ...(videoId ? { videoId } : {}),
  });

  it('shares an explicit tap\'s in-flight request per (episodeKey, videoId) and keeps dispatch alive when tap 2 supersedes tap 1\'s beforeFetch', async () => {
    let fetches = 0;
    let releaseLoad: (cache: VideoAlignCacheMap) => void = () => {};
    let releaseFetch: (value: VideoAlignmentResult) => void = () => {};
    const lookup = createVideoLookup({
      loadCache: () =>
        new Promise<VideoAlignCacheMap>((resolve) => {
          releaseLoad = resolve;
        }),
      saveCache: async () => {},
      fetchAlignment: () => {
        fetches += 1;
        return new Promise<VideoAlignmentResult>((resolve) => {
          releaseFetch = resolve;
        });
      },
      now: () => baseNow,
    });
    const req = makeRequest('ep-double-tap', publicPod.feedUrl, YT_ID);

    // Double-tap while cache load is pending: tap 2 invalidates tap 1's claim beforeFetch.
    let tap1Holds = true;
    const tap1 = lookup.lookup(req, { beforeFetch: () => tap1Holds });
    tap1Holds = false;
    const tap2 = lookup.lookup(req, { beforeFetch: () => true });

    releaseLoad({});
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fetches, 1, 'overlapping explicit taps share one HTTP request');

    // A third tap while fetch is already in flight joins the same promise.
    const tap3 = lookup.lookup(req, { beforeFetch: () => true });
    assert.equal(fetches, 1);

    releaseFetch({ available: true, videoId: YT_ID, offsets, youtubeChapters: [] });
    const [a1, a2, a3] = await Promise.all([tap1, tap2, tap3]);
    assert.equal(a1.offsets.length, 2);
    assert.equal(a2.offsets.length, 2);
    assert.equal(a3.offsets.length, 2);
    assert.equal(fetches, 1);

    // Different videoId for the same episode does NOT share the in-flight slot of another videoId.
    const reqOther = makeRequest('ep-other-vid', publicPod.feedUrl, YT_ID_2);
    const reqAuto = makeRequest('ep-other-vid', publicPod.feedUrl);
    let otherFetches = 0;
    const resolvers: ((v: VideoAlignmentResult) => void)[] = [];
    const lookup2 = createVideoLookup({
      loadCache: async () => ({}),
      saveCache: async () => {},
      fetchAlignment: () => {
        otherFetches += 1;
        return new Promise<VideoAlignmentResult>((resolve) => {
          resolvers.push(resolve);
        });
      },
      now: () => baseNow,
    });
    const pOther = lookup2.lookup(reqOther);
    const pAuto = lookup2.lookup(reqAuto);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(otherFetches, 2, 'distinct (episodeKey, videoId) keys run independently');
    resolvers.forEach((r) => r({ available: false, offsets: [], youtubeChapters: [] }));
    await Promise.all([pOther, pAuto]);
  });

  it('persists discoverOnly hits to SQLite across restarts without re-querying background, while explicit tap upgrades to alignment', async () => {
    let clock = baseNow;
    let fetches = 0;
    let savedCache: VideoAlignCacheMap = {};
    const answers: VideoAlignmentResult[] = [
      { available: false, videoId: YT_ID, offsets: [], youtubeChapters: [] },
      { available: true, videoId: YT_ID, offsets, youtubeChapters: [] },
    ];
    const makeLookup = () =>
      createVideoLookup({
        loadCache: async () => parseStoredVideoAlignCache(JSON.parse(JSON.stringify(savedCache))),
        saveCache: async (next) => {
          savedCache = JSON.parse(JSON.stringify(next));
        },
        fetchAlignment: async () => answers[Math.min(fetches++, answers.length - 1)],
        now: () => clock,
      });

    const req = makeRequest('ep-discover-persist');
    const firstSession = makeLookup();
    await firstSession.lookup({ ...req, discoverOnly: true });
    assert.equal(fetches, 1);
    assert.equal(savedCache[`${req.episodeKey}:auto`]?.discoveredOnly, true);

    // Relaunch 10 days later: knownVideoId is restored from SQLite with zero server calls.
    clock += 10 * DAY_MS;
    const secondSession = makeLookup();
    await secondSession.load();
    assert.equal(secondSession.knownVideoId(req.episodeKey), YT_ID);
    assert.equal(
      shouldAskInBackground({ plan: { kind: 'none' }, request: { ...req, discoverOnly: true }, playingVideo: false }, secondSession),
      false
    );
    const bgAgain = await secondSession.lookup({ ...req, discoverOnly: true });
    assert.equal(bgAgain.videoId, YT_ID);
    assert.equal(fetches, 1, 'background check after restart hits persisted discoveredOnly entry');

    // Explicit Watch Video tap still bypasses discoveredOnly to align and upgrades persisted cache.
    const explicit = await secondSession.lookup(req);
    assert.equal(fetches, 2, 'explicit tap upgrades discoveredOnly to full alignment');
    assert.equal(explicit.offsets.length, 2);
    assert.equal(savedCache[`${req.episodeKey}:auto`]?.available, true);
    assert.equal(savedCache[`${req.episodeKey}:auto`]?.discoveredOnly, undefined);

    // 6 days after alignment: still cached (7-day FOUND_ALIGN_TTL_MS); 8 days after alignment: expired so re-cut episodes re-align (DeepSeek F4).
    clock += 6 * DAY_MS;
    const thirdSession = makeLookup();
    const stillAligned = await thirdSession.lookup(req);
    assert.equal(stillAligned.offsets.length, 2);
    assert.equal(fetches, 2, 'found alignment stays cached for 7 days');

    clock += 2 * DAY_MS;
    const fourthSession = makeLookup();
    await fourthSession.lookup(req);
    assert.equal(fetches, 3, 'aligned offsets expire after 7 days (DeepSeek F4)');
  });

  it('DeepSeek F4: discoveredOnly entry stays cached for 90 days across restarts while aligned entries expire after 7 days', async () => {
    let clock = baseNow;
    let savedCache: VideoAlignCacheMap = {};
    let fetches = 0;
    const makeLookup = () =>
      createVideoLookup({
        loadCache: async () => parseStoredVideoAlignCache(JSON.parse(JSON.stringify(savedCache))),
        saveCache: async (next) => {
          savedCache = JSON.parse(JSON.stringify(next));
        },
        fetchAlignment: async () => {
          fetches += 1;
          return { available: false, videoId: YT_ID, offsets: [], youtubeChapters: [] };
        },
        now: () => clock,
      });

    const req = makeRequest('ep-ds-f4-discovered');
    const s1 = makeLookup();
    await s1.lookup({ ...req, discoverOnly: true });
    assert.equal(fetches, 1);

    // 89 days later: discoveredOnly hit is STILL fresh (90-day TTL).
    clock += 89 * DAY_MS;
    const s2 = makeLookup();
    await s2.load();
    assert.equal(s2.knownVideoId(req.episodeKey), YT_ID);
    await s2.lookup({ ...req, discoverOnly: true });
    assert.equal(fetches, 1, 'discoveredOnly hit stays fresh for 90 days');

    // 91 days later: discoveredOnly hit expires.
    clock += 2 * DAY_MS;
    const s3 = makeLookup();
    await s3.load();
    assert.equal(s3.knownVideoId(req.episodeKey), null);
  });

  it('skips a show\'s background checks for 14 days after 3 consecutive discoverOnly misses, while explicit taps and local links always check', async () => {
    let clock = baseNow;
    let fetches = 0;
    let savedCache: VideoAlignCacheMap = {};
    let savedShowMisses: VideoShowMissMap = {};
    let nextAnswer: VideoAlignmentResult = { available: false, offsets: [], youtubeChapters: [] };
    const makeLookup = () =>
      createVideoLookup({
        loadCache: async () => JSON.parse(JSON.stringify(savedCache)),
        saveCache: async (next) => {
          savedCache = JSON.parse(JSON.stringify(next));
        },
        loadShowMisses: async () => JSON.parse(JSON.stringify(savedShowMisses)),
        saveShowMisses: async (next) => {
          savedShowMisses = JSON.parse(JSON.stringify(next));
        },
        fetchAlignment: async () => {
          fetches += 1;
          return nextAnswer;
        },
        now: () => clock,
      });

    const showA = 'https://feeds.example.com/audio-only-show.xml';
    const showB = 'https://feeds.example.com/other-show.xml';
    const ep1 = makeRequest('ep-1', showA);
    const ep2 = makeRequest('ep-2', showA);
    const ep3 = makeRequest('ep-3', showA);
    const ep4 = makeRequest('ep-4', showA);
    const ep5 = makeRequest('ep-5', showA);
    const epB1 = makeRequest('ep-b1', showB);

    const lookup1 = makeLookup();
    // Miss #1 on ep1
    await lookup1.lookup({ ...ep1, discoverOnly: true });
    assert.equal(fetches, 1);
    assert.equal(lookup1.isShowBackgroundCooledDown(showA), false);

    // Transient failure / pending on ep2 must NOT advance the show miss count
    nextAnswer = { available: false, offsets: [], youtubeChapters: [], transientFailure: true };
    await lookup1.lookup({ ...ep2, discoverOnly: true });
    nextAnswer = { available: false, offsets: [], youtubeChapters: [], pending: true };
    await lookup1.lookup({ ...ep2, discoverOnly: true });
    assert.equal(lookup1.isShowBackgroundCooledDown(showA), false);

    // Repeating ep1 after 24h miss expiry must NOT count as a second distinct episode
    nextAnswer = { available: false, offsets: [], youtubeChapters: [] };
    clock += NEGATIVE_ALIGN_TTL_MS + 1;
    await lookup1.lookup({ ...ep1, discoverOnly: true });
    assert.equal(lookup1.isShowBackgroundCooledDown(showA), false);

    // Definite misses on ep2 and ep3 complete 3 distinct consecutive misses -> 14-day cooldown
    await lookup1.lookup({ ...ep2, discoverOnly: true });
    assert.equal(lookup1.isShowBackgroundCooledDown(showA), false);
    await lookup1.lookup({ ...ep3, discoverOnly: true });
    assert.equal(lookup1.isShowBackgroundCooledDown(showA), true);
    const fetchesAtCooldown = fetches;

    // Cooldown survives app restart!
    const lookup2 = makeLookup();
    await lookup2.load();
    assert.equal(lookup2.isShowBackgroundCooledDown(showA), true);
    assert.equal(
      shouldAskInBackground({ plan: { kind: 'none' }, request: { ...ep4, discoverOnly: true }, playingVideo: false }, lookup2),
      false,
      'cooled-down show skips player background check'
    );
    const startedBg = await requestBackgroundVideoLookup(
      {
        readCurrent: () => ({
          episode: {
            ...publicEp,
            id: 'ep-4-id',
            guid: 'ep-4',
            mediaType: 'audio',
            descriptionHtml: 'No links.',
          },
          podcast: { ...publicPod, feedUrl: showA },
          isVideo: false,
        }),
        isForeground: () => true,
      },
      lookup2
    );
    assert.equal(startedBg, false, 'cooled-down show skips play-time background lookup');
    await lookup2.lookup({ ...ep4, discoverOnly: true });
    assert.equal(fetches, fetchesAtCooldown, 'direct discoverOnly lookup also respects cooldown');

    // Another show is NOT affected by showA's cooldown.
    assert.equal(lookup2.isShowBackgroundCooledDown(showB), false);
    await lookup2.lookup({ ...epB1, discoverOnly: true });
    assert.equal(fetches, fetchesAtCooldown + 1);

    // Local video link in feed/show notes still produces a local plan and its explicit tap ALWAYS checks!
    const linkedPlan = planEpisodeWatchVideo({
      episode: { mediaType: 'audio', description: `Watch https://youtu.be/${YT_ID}` },
      isVideo: false,
      canAskServer: true,
    });
    assert.equal(linkedPlan.kind, 'youtube');
    nextAnswer = { available: true, videoId: YT_ID, offsets, youtubeChapters: [] };
    const explicitLinked = await lookup2.lookup({ ...ep4, videoId: YT_ID });
    assert.equal(fetches, fetchesAtCooldown + 2, 'explicit tap with local link always checks even during cooldown');
    assert.equal(explicitLinked.offsets.length, 2);
    // Finding a video resets the show cooldown immediately!
    assert.equal(lookup2.isShowBackgroundCooledDown(showA), false);

    // Re-trigger 3 misses, then verify cooldown expires after 14 days AND explicit tap without videoId always checks during cooldown.
    nextAnswer = { available: false, offsets: [], youtubeChapters: [] };
    for (const g of ['ep-r1', 'ep-r2', 'ep-r3']) {
      await lookup2.lookup({ ...makeRequest(g, showA), discoverOnly: true });
    }
    assert.equal(lookup2.isShowBackgroundCooledDown(showA), true);
    const fetchesBeforeExplicit = fetches;
    await lookup2.lookup(ep5);
    assert.equal(fetches, fetchesBeforeExplicit + 1, 'explicit tap without videoId always checks during cooldown');

    // 14 days later: cooldown expires and background check is allowed again.
    clock += VIDEO_SHOW_MISS_COOLDOWN_MS;
    assert.equal(lookup2.isShowBackgroundCooledDown(showA), false);
    assert.equal(
      shouldAskInBackground({ plan: { kind: 'none' }, request: { ...makeRequest('ep-after-14d', showA), discoverOnly: true }, playingVideo: false }, lookup2),
      true
    );

    // Non-consecutive streak: 2 misses -> 1 hit -> 1 miss must NOT cool down the show.
    const showC = 'https://feeds.example.com/mixed-show.xml';
    nextAnswer = { available: false, offsets: [], youtubeChapters: [] };
    await lookup2.lookup({ ...makeRequest('c-1', showC), discoverOnly: true });
    await lookup2.lookup({ ...makeRequest('c-2', showC), discoverOnly: true });
    nextAnswer = { available: false, videoId: YT_ID, offsets: [], youtubeChapters: [] };
    await lookup2.lookup({ ...makeRequest('c-3', showC), discoverOnly: true });
    nextAnswer = { available: false, offsets: [], youtubeChapters: [] };
    await lookup2.lookup({ ...makeRequest('c-4', showC), discoverOnly: true });
    assert.equal(lookup2.isShowBackgroundCooledDown(showC), false, 'a video hit resets the consecutive miss streak');
  });

  it('keeps show-miss clear intact across transient loadShowMisses outage recovery', async () => {
    const show = 'https://feeds.example.com/recover-show.xml';
    const showKey = 'feeds.example.com/recover-show.xml';
    let failMissLoad = true;
    let missSaves = 0;
    let diskMisses: VideoShowMissMap = {
      [showKey]: {
        missEpisodeKeys: [
          computeEpisodeKey({ feedUrl: show, guid: 'd-1' }),
          computeEpisodeKey({ feedUrl: show, guid: 'd-2' }),
        ],
        cooledUntilMs: 0,
        updatedAt: baseNow - 1000,
      },
    };
    let nextAnswer: VideoAlignmentResult = { available: false, videoId: YT_ID, offsets: [], youtubeChapters: [] };
    const lookup = createVideoLookup({
      loadCache: async () => ({}),
      saveCache: async () => {},
      loadShowMisses: async () => {
        if (failMissLoad) throw new Error('SQLite busy');
        return JSON.parse(JSON.stringify(diskMisses));
      },
      saveShowMisses: async (next) => {
        missSaves += 1;
        diskMisses = JSON.parse(JSON.stringify(next));
      },
      fetchAlignment: async () => nextAnswer,
      now: () => baseNow,
    });

    await lookup.load();
    assert.equal(lookup.isLoaded(), false, 'failed show-miss load keeps isLoaded false');
    // While disk is unread: ep3 hits (clearing prior streak), then ep4 misses (count = 1).
    await lookup.lookup({ ...makeRequest('d-3', show), discoverOnly: true });
    nextAnswer = { available: false, offsets: [], youtubeChapters: [] };
    await lookup.lookup({ ...makeRequest('d-4', show), discoverOnly: true });
    assert.equal(missSaves, 0, 'never writes show misses before a clean disk read');

    // Disk recovers: old [d-1, d-2] stays cleared, only [d-4] survives (NOT 3 misses / cooldown).
    failMissLoad = false;
    await lookup.load();
    assert.equal(lookup.isLoaded(), true);
    assert.equal(lookup.isShowBackgroundCooledDown(show), false);
    assert.equal(missSaves, 1);
    assert.equal(diskMisses[showKey]?.missEpisodeKeys.length, 1);
  });

  it('Astra F13: explicit pending response naming a different video invalidates older discoveredOnly entry and kept auto answer clears superseded named fallback', async () => {
    let clock = baseNow;
    let savedCache: VideoAlignCacheMap = {};
    const answers: VideoAlignmentResult[] = [
      // 1. Background discovery persists video A (`discoveredOnly: true`).
      { available: false, videoId: YT_ID, offsets: [], youtubeChapters: [] },
      // 2. Five days later, explicit tap returns video B with `pending: true`.
      { available: false, videoId: YT_ID_2, pending: true, offsets: [], youtubeChapters: [] },
    ];
    let fetches = 0;
    const makeLookup = () =>
      createVideoLookup({
        loadCache: async () => parseStoredVideoAlignCache(JSON.parse(JSON.stringify(savedCache))),
        saveCache: async (next) => {
          savedCache = JSON.parse(JSON.stringify(next));
        },
        fetchAlignment: async () => answers[Math.min(fetches++, answers.length - 1)],
        now: () => clock,
      });

    const req = makeRequest('ep-f13-superseded');
    const lookup1 = makeLookup();
    await lookup1.lookup({ ...req, discoverOnly: true });
    assert.equal(lookup1.knownVideoId(req.episodeKey), YT_ID);
    assert.equal(savedCache[`${req.episodeKey}:auto`]?.discoveredOnly, true);

    clock += 5 * DAY_MS;
    const explicit = await lookup1.lookup(req);
    assert.equal(explicit.videoId, YT_ID_2);
    assert.equal(
      lookup1.knownVideoId(req.episodeKey),
      YT_ID_2,
      'newer authoritative pending video B must immediately supersede older discoveredOnly video A'
    );
    assert.equal(
      savedCache[`${req.episodeKey}:auto`],
      undefined,
      'stale discoveredOnly video A must be removed from persisted cache'
    );

    // Relaunching offline must NOT resurrect video A.
    const lookupAfterRestart = makeLookup();
    await lookupAfterRestart.load();
    assert.equal(lookupAfterRestart.knownVideoId(req.episodeKey), null);

    // Part (b): replacing a persistent :auto entry clears any superseded fallback in `named`
    // so video A cannot resurface after a 24h explicit unaligned entry for video B expires.
    const answers2: VideoAlignmentResult[] = [
      { available: false, videoId: YT_ID, pending: true, offsets: [], youtubeChapters: [] },
      { available: false, videoId: YT_ID_2, offsets: [], youtubeChapters: [] },
    ];
    let f2 = 0;
    const lookup2 = createVideoLookup({
      loadCache: async () => ({}),
      saveCache: async () => {},
      fetchAlignment: async () => answers2[Math.min(f2++, answers2.length - 1)],
      now: () => clock,
    });
    const req2 = makeRequest('ep-f13-named-clear');
    // Seed `named` with YT_ID via pending answer at t0.
    await lookup2.lookup(req2);
    assert.equal(lookup2.knownVideoId(req2.episodeKey), YT_ID);
    // 10 minutes later, kept explicit unaligned answer names YT_ID_2 (24h TTL).
    clock += 10 * 60 * 1000;
    await lookup2.lookup(req2);
    assert.equal(lookup2.knownVideoId(req2.episodeKey), YT_ID_2);
    // Wait until YT_ID's original 24h TTL has NOT expired yet relative to t0? Wait: advance past YT_ID_2's
    // 24h TTL ONLY if named had a longer TTL (e.g. from retainEvictedVideos 90-day TTL).
    // Test the eviction scenario directly: discoverOnly YT_ID is evicted into `named` (90-day TTL),
    // then kept unaligned YT_ID_2 (24h TTL) is stored; after 2 days YT_ID_2 expires and YT_ID must NOT resurface!
    const oldCache: VideoAlignCacheMap = {};
    for (let i = 0; i < MAX_CACHED_ALIGN_ENTRIES; i += 1) {
      const k = computeEpisodeKey({ feedUrl: publicPod.feedUrl, guid: `pad-${i}` });
      oldCache[`${k}:auto`] = {
        available: true,
        videoId: YT_ID,
        offsets,
        youtubeChapters: [],
        cachedAt: clock - (MAX_CACHED_ALIGN_ENTRIES - i),
      };
    }
    // Make req2 the oldest entry in cache so adding one unrelated entry evicts it into `named` with 90-day TTL.
    const reqEvict = makeRequest('ep-f13-evict');
    const oldestKey = Object.keys(oldCache)[0];
    delete oldCache[oldestKey];
    oldCache[`${reqEvict.episodeKey}:auto`] = {
      available: false,
      videoId: YT_ID,
      discoveredOnly: true,
      offsets: [],
      youtubeChapters: [],
      cachedAt: clock - 5000,
    };
    let nextEvictAnswer: VideoAlignmentResult = { available: false, offsets: [], youtubeChapters: [] };
    const lookupEvict = createVideoLookup({
      loadCache: async () => oldCache,
      saveCache: async () => {},
      fetchAlignment: async () => nextEvictAnswer,
      now: () => clock,
    });
    // Trigger eviction of reqEvict into `named` (90-day TTL for YT_ID) by caching a brand-new episode.
    await lookupEvict.lookup({ ...makeRequest('ep-trigger-evict'), discoverOnly: true });
    assert.equal(lookupEvict.knownVideoId(reqEvict.episodeKey), YT_ID, 'evicted discoveredOnly preserved in named');
    // Now explicit tap for reqEvict stores a kept unaligned answer naming YT_ID_2 (24h TTL).
    nextEvictAnswer = { available: false, videoId: YT_ID_2, offsets: [], youtubeChapters: [] };
    await lookupEvict.lookup(reqEvict);
    assert.equal(lookupEvict.knownVideoId(reqEvict.episodeKey), YT_ID_2);
    // Advance 2 days: YT_ID_2's 24h entry expires; superseded YT_ID from `named` must NOT resurface!
    clock += 2 * DAY_MS;
    assert.equal(lookupEvict.knownVideoId(reqEvict.episodeKey), null, 'superseded fallback YT_ID must not resurface');
  });

  it('Astra F14: HTTP 400 / rejected video requests never count toward the 3-miss show cooldown', async () => {
    const show = 'https://feeds.example.com/long-guid-show.xml';
    let serverCalls = 0;
    const fetchImpl = (async () => {
      serverCalls += 1;
      return new Response(JSON.stringify({ error: 'INVALID_GUID' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    // 1. Server HTTP 400 on 3 valid-length episodes must return rejected: true and NEVER cool down the show.
    const lookup = createVideoLookup({
      loadCache: async () => ({}),
      saveCache: async () => {},
      fetchAlignment: (req) => fetchVideoAlignment({ ...req, fetchImpl }),
      now: () => baseNow,
    });
    for (let i = 1; i <= 3; i += 1) {
      await lookup.lookup({ ...makeRequest(`bad-400-${i}`, show), discoverOnly: true });
    }
    assert.equal(serverCalls, 3);
    assert.equal(
      lookup.isShowBackgroundCooledDown(show),
      false,
      'HTTP 400 rejected requests must NOT trigger the 14-day show cooldown'
    );

    // 2. Client-side 1,025-char GUIDs also return rejected: true (0 server calls, no show cooldown).
    let longGuidCalls = 0;
    const lookupLong = createVideoLookup({
      loadCache: async () => ({}),
      saveCache: async () => {},
      fetchAlignment: (req) =>
        fetchVideoAlignment({
          ...req,
          fetchImpl: (async () => {
            longGuidCalls += 1;
            return new Response(JSON.stringify({ error: 'INVALID_GUID' }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            });
          }) as unknown as typeof fetch,
        }),
      now: () => baseNow,
    });
    for (let i = 1; i <= 3; i += 1) {
      const longGuid = `g${i}-${'x'.repeat(1025)}`;
      await lookupLong.lookup({ ...makeRequest(longGuid, show), discoverOnly: true });
    }
    assert.equal(longGuidCalls, 0, 'GUIDs > 1024 chars rejected before sending HTTP 400');
    assert.equal(
      lookupLong.isShowBackgroundCooledDown(show),
      false,
      'oversized GUID rejections must NOT cool down valid episodes of the same show'
    );
    const validEp = makeRequest('valid-ep-4', show);
    assert.equal(
      shouldAskInBackground({ plan: { kind: 'none' }, request: { ...validEp, discoverOnly: true }, playingVideo: false }, lookupLong),
      true,
      '4th valid episode still runs background discovery'
    );
  });

  it('Round 2 Astra F13: disk recovery reconciles against named even when in-memory cache was null and persists invalidation', async () => {
    let clock = baseNow;
    const req = makeRequest('ep-r2-f13-null-cache');
    const key = `${req.episodeKey}:auto`;
    let savedCache: VideoAlignCacheMap = {
      [key]: {
        available: false,
        videoId: YT_ID,
        discoveredOnly: true,
        offsets: [],
        youtubeChapters: [],
        cachedAt: clock - DAY_MS,
      },
    };
    let diskFailed = true;
    let saveCalls = 0;

    const lookup = createVideoLookup({
      loadCache: async () => {
        if (diskFailed) throw new Error('sqlite busy');
        return parseStoredVideoAlignCache(JSON.parse(JSON.stringify(savedCache)));
      },
      saveCache: async (next) => {
        saveCalls += 1;
        savedCache = JSON.parse(JSON.stringify(next));
      },
      fetchAlignment: async () => ({
        available: false,
        videoId: YT_ID_2,
        pending: true,
        offsets: [],
        youtubeChapters: [],
      }),
      now: () => clock,
    });

    // 1. Initial load fails (`cache` remains null), then explicit auto-discovery returns pending with video B (`named` holds B, `cache` still null).
    const first = await lookup.lookup(req);
    assert.equal(first.videoId, YT_ID_2);
    assert.equal(lookup.knownVideoId(req.episodeKey), YT_ID_2);

    // 2. Disk recovers: stale discoveredOnly video A on disk MUST be invalidated against `named` (video B) and persisted!
    diskFailed = false;
    await lookup.load();
    assert.equal(
      lookup.knownVideoId(req.episodeKey),
      YT_ID_2,
      'disk recovery must not restore superseded discoveredOnly video A over named video B'
    );
    assert.equal(saveCalls, 1, 'disk invalidation must be persisted to storage');
    assert.equal(savedCache[key], undefined, 'superseded discoveredOnly video A removed from persisted cache');
  });
});

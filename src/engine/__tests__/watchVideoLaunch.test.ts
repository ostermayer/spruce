import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { VideoAlignRequest } from '../playback/videoAlignClient';
import { planEpisodeWatchVideo, planWatchVideo, VideoLookupAnswer, WatchVideoPlan } from '../playback/videoLookup';
import { EpisodeVideoSource, youtubeVideoSource } from '../playback/videoSources';
import { nudgeVideoLaunchTiming } from '../playback/videoTimeMap';
import {
  createLaunchClaims,
  FINDING_VIDEO_NOTICE,
  NO_VIDEO_NOTICE,
  VIDEO_NOT_READY_NOTICE,
  openExternalVideo,
  PendingExternalLaunch,
  runWatchVideoTap,
  WatchVideoLaunchDeps,
  WatchVideoNotice,
  WatchVideoTap,
} from '../playback/watchVideoLaunch';

const YT_ID = 'dQw4w9WgXcQ';
const YT_ID_2 = 'abc123XYZ_-';
const youtube = youtubeVideoSource(YT_ID)!;
/** The video the menu already knows: a Spotify link, or a video the server named before. */
const knownVideo = youtubeVideoSource(YT_ID_2)!;
const request: VideoAlignRequest = { episodeKey: 'a'.repeat(64), feedUrl: 'https://f.example.com/rss', guid: 'g' };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** A fake store and player screen: what the tap reads and every call it makes. */
function harness(startEpisodeId = 'A') {
  const store = { current: startEpisodeId as string | null, listenerPlays: 0, loading: false, positionSec: 400 };
  const calls = {
    paused: 0,
    opened: [] as string[],
    switched: [] as string[],
    hud: [] as string[],
    notices: [] as WatchVideoNotice[],
    remembered: [] as (PendingExternalLaunch | null)[],
    scheduled: [] as (() => void)[],
  };
  const claims = createLaunchClaims({
    currentEpisodeId: () => store.current,
    listenerPlays: () => store.listenerPlays,
    isPlayLoading: () => store.loading,
  });
  const lookupAnswer = deferred<VideoLookupAnswer>();
  const depsFor = (episodeId: string, openUrl?: (url: string) => Promise<void>): WatchVideoLaunchDeps => {
    const ticket = claims.begin(episodeId);
    return {
      holds: () => claims.holds(ticket),
      switchRssVideo: async (id) => {
        calls.switched.push(id);
      },
      lookup: () => lookupAnswer.promise,
      loadShowOffset: async () => 0,
      audioPositionSec: () => store.positionSec,
      pausePlayback: () => {
        calls.paused += 1;
      },
      openUrl:
        openUrl ??
        (async (url) => {
          calls.opened.push(url);
        }),
      showHud: (message) => calls.hud.push(message),
      notify: (notice) => calls.notices.push(notice),
      remember: (launch) => calls.remembered.push(launch),
      scheduleNotice: (show) => {
        calls.scheduled.push(show);
        return () => {
          calls.scheduled = calls.scheduled.filter((s) => s !== show);
        };
      },
    };
  };
  return { store, calls, claims, lookupAnswer, depsFor };
}

const discoverTap = (episodeId = 'A'): WatchVideoTap => ({
  plan: { kind: 'discover', fallback: knownVideo },
  request,
  episodeId,
  podcastId: 'pod',
  chapters: [],
});
const found: VideoLookupAnswer = { videoId: YT_ID, offsets: [], youtubeChapters: [], retryLater: false };

describe('Watch Video launch: a waiting tap never touches a newer episode', () => {
  it('opens the found video for the episode that is still playing', async () => {
    const h = harness();
    const run = runWatchVideoTap(discoverTap(), h.depsFor('A'));
    h.lookupAnswer.resolve(found);
    await run;
    assert.equal(h.calls.paused, 1);
    assert.deepEqual(h.calls.opened, [`https://youtu.be/${YT_ID}?t=397`]);
  });

  it('drops the tap while another episode loads, as its pause would cancel that load', async () => {
    const h = harness();
    const run = runWatchVideoTap(discoverTap(), h.depsFor('A'));
    // B loads (an advance, or a play whose count the test leaves alone); A stays current until B commits.
    h.store.loading = true;
    h.lookupAnswer.resolve(found);
    await run;
    assert.equal(h.calls.paused, 0, 'the pause would cancel B');
    assert.deepEqual(h.calls.opened, []);
  });

  it('drops the tap after any play the listener started, even of the same episode', async () => {
    const h = harness();
    const run = runWatchVideoTap(discoverTap(), h.depsFor('A'));
    h.store.listenerPlays += 1;
    h.lookupAnswer.resolve(found);
    await run;
    assert.equal(h.calls.paused, 0);
  });

  it('drops the tap when the episode changed, or a newer tap or screen change ended it', async () => {
    for (const change of ['episode', 'newer tap', 'invalidate'] as const) {
      const h = harness();
      const run = runWatchVideoTap(discoverTap(), h.depsFor('A'));
      if (change === 'episode') h.store.current = 'B';
      if (change === 'newer tap') h.claims.begin('A');
      if (change === 'invalidate') h.claims.invalidate();
      h.lookupAnswer.resolve(found);
      await run;
      assert.equal(h.calls.paused, 0, change);
      assert.deepEqual(h.calls.notices, [], change);
    }
  });

  it('never switches the stream of an episode the menu was not opened on', async () => {
    const rssTap: WatchVideoTap = { ...discoverTap(), plan: { kind: 'rss_video' } };
    const h = harness();
    const deps = h.depsFor('A');
    h.store.current = 'B'; // A finished and B started during the menu's delay
    await runWatchVideoTap(rssTap, deps);
    assert.deepEqual(h.calls.switched, []);

    const same = harness();
    await runWatchVideoTap(rssTap, same.depsFor('A'));
    assert.deepEqual(same.calls.switched, ['A'], 'the store gets the episode to check it again');
  });

  it('shows "Finding video" only while the tap still holds', async () => {
    const h = harness();
    const run = runWatchVideoTap(discoverTap(), h.depsFor('A'));
    assert.equal(h.calls.scheduled.length, 1);
    h.store.current = 'B';
    h.calls.scheduled[0]();
    assert.deepEqual(h.calls.hud, []);
    h.store.current = 'A';
    h.calls.scheduled[0]();
    assert.deepEqual(h.calls.hud, [FINDING_VIDEO_NOTICE]);
    h.lookupAnswer.resolve(found);
    await run;
    assert.equal(h.calls.scheduled.length, 0, 'the notice is cancelled once the answer is in');
  });

  it('opens the video the menu knew when the server names none now, only while the tap holds', async () => {
    const retry: VideoLookupAnswer = { offsets: [], youtubeChapters: [], retryLater: true };
    const h = harness();
    const run = runWatchVideoTap(discoverTap(), h.depsFor('A'));
    h.lookupAnswer.resolve(retry);
    await run;
    assert.deepEqual(h.calls.opened, [`https://youtu.be/${YT_ID_2}?t=397`]);
    assert.deepEqual(h.calls.notices, [], 'no "Still Looking"');

    const moved = harness();
    const stale = runWatchVideoTap(discoverTap(), moved.depsFor('A'));
    moved.store.current = 'B';
    moved.lookupAnswer.resolve(retry);
    await stale;
    assert.deepEqual([moved.calls.opened, moved.calls.notices], [[], []], 'nothing about A over B');
  });

  it('never opens a video the feed\'s notes share, though the server names it', async () => {
    const h = harness();
    const tap = { ...discoverTap(), plan: { kind: 'discover' as const, fallback: knownVideo, excludedVideoIds: [YT_ID] } };
    const run = runWatchVideoTap(tap, h.depsFor('A'));
    h.lookupAnswer.resolve(found);
    await run;
    assert.deepEqual(h.calls.opened, [`https://youtu.be/${YT_ID_2}?t=397`]);
  });

  it('checks the claim again after the stored offsets load, right before the pause', async () => {
    const h = harness();
    const offset = deferred<number>();
    const deps = { ...h.depsFor('A'), loadShowOffset: () => offset.promise };
    const run = runWatchVideoTap(discoverTap(), deps);
    h.lookupAnswer.resolve(found);
    await new Promise((r) => setImmediate(r));
    h.store.current = 'B';
    offset.resolve(0);
    await run;
    assert.equal(h.calls.paused, 0);
  });

  it('forgets the launch and says so when no app opens the video', async () => {
    const h = harness();
    const deps = h.depsFor('A', async () => {
      throw new Error('no app');
    });
    const run = runWatchVideoTap(discoverTap(), deps);
    h.lookupAnswer.resolve(found);
    await run;
    assert.equal(h.calls.remembered.at(-1), null);
    assert.deepEqual(h.calls.notices, ['open_failed']);
  });
});

describe('Watch Video launch: Reopen nudges the original launch', () => {
  it('reopens at the first launch\'s audio second plus the nudge, wherever the audio is now', async () => {
    const h = harness();
    const offsets = [
      { audioStartSec: 0, videoStartSec: 0 },
      { audioStartSec: 345, videoStartSec: 300 },
    ];
    const plan: WatchVideoPlan = { kind: 'youtube', source: youtube };
    const run = runWatchVideoTap({ ...discoverTap(), plan }, h.depsFor('A'));
    h.lookupAnswer.resolve({ videoId: YT_ID, offsets, youtubeChapters: [], retryLater: false });
    await run;
    assert.deepEqual(h.calls.opened, [`https://youtu.be/${YT_ID}?t=352`]);
    const launch = h.calls.remembered.at(-1)!;
    assert.equal(launch.audioPositionSec, 400);

    h.store.positionSec = 450; // the listener played on in Spruce before Reopen
    const nudged = { ...launch, timing: nudgeVideoLaunchTiming(launch.timing, 'video_ahead') };
    await openExternalVideo(nudged, h.depsFor('A'));
    assert.equal(h.calls.opened.at(-1), `https://youtu.be/${YT_ID}?t=342`);
    assert.equal(h.calls.remembered.at(-1)?.audioPositionSec, 400);
  });

  it('reopens nothing once another episode plays', async () => {
    const h = harness();
    const launch: PendingExternalLaunch = {
      episodeId: 'A',
      podcastId: 'pod',
      source: youtube,
      timing: { chapterOffsets: [], nudgeSec: 0, savesShowOffset: true },
      audioPositionSec: 400,
    };
    h.store.current = 'B';
    await openExternalVideo(launch, h.depsFor('A'));
    assert.equal(h.calls.paused, 0);
  });
});

describe('Watch Video hook wiring', () => {
  const root = path.resolve(__dirname, '../../..');
  const hookSrc = fs.readFileSync(path.join(root, 'src/components/useWatchVideoAction.ts'), 'utf8');

  it('runs taps and Reopen through the tested launch rules, with one claim per tap', () => {
    assert.match(hookSrc, /runWatchVideoTap\(/);
    assert.match(hookSrc, /openExternalVideo\(/);
    assert.match(hookSrc, /createLaunchClaims\(/);
    assert.match(hookSrc, /holds: \(\) => claims\.holds\(ticket\)/);
  });
});

describe('Watch Video final check: the feed video already plays (F16)', () => {
  const rssVideo: EpisodeVideoSource = { kind: 'rss_video', url: 'https://cdn.example.com/v.mp4' };
  // Audio-to-video offsets the server would answer: applied to a video position, they misplace it.
  const aligned: VideoLookupAnswer = {
    videoId: YT_ID,
    offsets: [
      { audioStartSec: 0, videoStartSec: 0 },
      { audioStartSec: 300, videoStartSec: 200 },
    ],
    youtubeChapters: [],
    retryLater: false,
  };

  it('opens the feed\'s YouTube link at the video\'s own time and asks the server nothing', async () => {
    const h = harness();
    const lookups: VideoAlignRequest[] = [];
    const deps: WatchVideoLaunchDeps = {
      ...h.depsFor('A'),
      lookup: async (lookupRequest) => {
        lookups.push(lookupRequest);
        return aligned;
      },
    };
    const plan = planWatchVideo({ sources: [rssVideo, youtube], primary: youtube, canAskServer: true, playingVideo: true });
    await runWatchVideoTap({ plan, request, episodeId: 'A', podcastId: 'pod', chapters: [] }, deps);
    assert.equal(lookups.length, 0, 'no alignment request while the video plays');
    assert.equal(h.calls.paused, 1);
    assert.deepEqual(h.calls.opened, [`https://youtu.be/${YT_ID}?t=397`]);
  });

  it('still aligns the same link while the audio plays', async () => {
    const h = harness();
    let lookups = 0;
    const deps: WatchVideoLaunchDeps = {
      ...h.depsFor('A'),
      lookup: async () => {
        lookups += 1;
        return aligned;
      },
    };
    const plan = planWatchVideo({ sources: [youtube], primary: youtube, canAskServer: true, playingVideo: false });
    await runWatchVideoTap({ plan, request, episodeId: 'A', podcastId: 'pod', chapters: [] }, deps);
    assert.equal(lookups, 1);
    assert.equal(h.calls.opened.length, 1);
    assert.notEqual(h.calls.opened[0], `https://youtu.be/${YT_ID}?t=397`, 'the audio time maps through the offsets');
  });
});

describe('Watch Video round 4: the player\'s own plan while its feed video plays (Astra F20)', () => {
  const episode = {
    mediaType: 'audio' as const,
    mediaUrl: 'https://cdn.example.com/ep1.mp3',
    alternateMediaUrl: 'https://cdn.example.com/v.mp4',
    alternateMediaType: 'video' as const,
    alternateMimeType: 'video/mp4',
    contentLinks: [{ href: `https://youtu.be/${YT_ID}`, label: 'YouTube' }],
  };

  it('opens the YouTube link at the playhead and asks the server nothing', async () => {
    const h = harness();
    let lookups = 0;
    const deps: WatchVideoLaunchDeps = {
      ...h.depsFor('A'),
      lookup: async () => {
        lookups += 1;
        return { videoId: YT_ID, offsets: [], youtubeChapters: [], retryLater: false };
      },
    };
    const plan = planEpisodeWatchVideo({ episode, isVideo: true, canAskServer: true });
    // The feed player owns the stage, even on a device that can play YouTube inline.
    deps.openInline = async () => assert.fail('cannot put YouTube behind a feed video');
    await runWatchVideoTap({ plan, request, episodeId: 'A', podcastId: 'pod', chapters: [] }, deps);
    assert.equal(h.calls.paused, 1);
    assert.equal(lookups, 0);
    assert.deepEqual(h.calls.opened, [`https://youtu.be/${YT_ID}?t=397`]);
  });

  it('offers the feed\'s video while the audio plays', () => {
    assert.equal(planEpisodeWatchVideo({ episode, isVideo: false, canAskServer: true }).kind, 'rss_video');
    assert.equal(planEpisodeWatchVideo({ episode: undefined, isVideo: false, canAskServer: false }).kind, 'none');
  });
});

describe('Watch Video launch: YouTube plays inline in the player (inline YouTube)', () => {
  const inlineDeps = (h: ReturnType<typeof harness>, started: unknown[], accept = true): WatchVideoLaunchDeps => ({
    ...h.depsFor('A'),
    openInline: async (launch) => {
      started.push(launch);
      return accept;
    },
  });

  it('plays a YouTube video inline from the mapped second; nothing opens outside', async () => {
    const h = harness();
    const started: unknown[] = [];
    const run = runWatchVideoTap(discoverTap(), inlineDeps(h, started));
    h.lookupAnswer.resolve(found);
    await run;
    assert.deepEqual(started, [
      {
        episodeId: 'A',
        podcastId: 'pod',
        source: youtube,
        timing: { chapterOffsets: [], nudgeSec: 0, savesShowOffset: true },
        audioPositionSec: 400,
      },
    ]);
    assert.deepEqual([h.calls.opened, h.calls.paused], [[], 0], 'the inline session pauses the podcast itself');
  });

  it('opens YouTube at the time when the player cannot play it inline', async () => {
    const h = harness();
    const run = runWatchVideoTap(discoverTap(), inlineDeps(h, [], false));
    h.lookupAnswer.resolve(found);
    await run;
    assert.deepEqual(h.calls.opened, [`https://youtu.be/${YT_ID}?t=397`]);
  });

  it('never plays a Spotify link inline, nor anything once the tap lost its claim', async () => {
    const spotify: EpisodeVideoSource = { kind: 'spotify', url: 'https://open.spotify.com/episode/4rOoJ6Egrf8K2IrywzwOMk', spotifyEpisodeId: '4rOoJ6Egrf8K2IrywzwOMk' };
    const h = harness();
    const started: unknown[] = [];
    await runWatchVideoTap({ ...discoverTap(), plan: { kind: 'open', source: spotify } }, inlineDeps(h, started));
    assert.deepEqual(started, []);
    assert.equal(h.calls.opened.length, 1);

    const moved = harness();
    const late: unknown[] = [];
    const run = runWatchVideoTap(discoverTap(), inlineDeps(moved, late));
    moved.store.current = 'B';
    moved.lookupAnswer.resolve(found);
    await run;
    assert.deepEqual(late, []);
  });
});

describe('Watch Video launch: review of fix/video-notes (2026-12-16)', () => {
  const miss: VideoLookupAnswer = { offsets: [], youtubeChapters: [], retryLater: false };
  const serverOnly = (): WatchVideoTap => ({
    ...discoverTap(),
    plan: { kind: 'discover', fallback: knownVideo, fallbackFromServer: true },
  });

  it('Astra F13: a definite miss opens no video only the server named before', async () => {
    const h = harness();
    const run = runWatchVideoTap(serverOnly(), h.depsFor('A'));
    h.lookupAnswer.resolve(miss);
    await run;
    assert.equal(h.calls.paused, 0);
    assert.deepEqual(h.calls.opened, []);
    assert.deepEqual(h.calls.hud, [NO_VIDEO_NOTICE]);
  });

  it('says why nothing opened only while the tap holds', async () => {
    for (const current of ['A', 'B']) {
      const h = harness();
      const run = runWatchVideoTap(serverOnly(), h.depsFor('A'));
      h.store.current = current;
      h.lookupAnswer.resolve(miss);
      await run;
      assert.deepEqual(h.calls.hud, current === 'A' ? [NO_VIDEO_NOTICE] : []);
      assert.deepEqual(h.calls.notices, []);
    }
  });

  it('Astra F13: an answer still pending opens the video the server named, unaligned', async () => {
    const h = harness();
    const run = runWatchVideoTap(serverOnly(), h.depsFor('A'));
    h.lookupAnswer.resolve({ ...miss, retryLater: true });
    await run;
    assert.deepEqual(h.calls.opened, [`https://youtu.be/${YT_ID_2}?t=397`]);
  });

  it('Astra F13: a found video the plan excludes opens nothing where only the server named one', async () => {
    const h = harness();
    const tap: WatchVideoTap = { ...serverOnly(), plan: { kind: 'discover', fallback: knownVideo, fallbackFromServer: true, excludedVideoIds: [YT_ID] } };
    const run = runWatchVideoTap(tap, h.depsFor('A'));
    h.lookupAnswer.resolve(found);
    await run;
    assert.deepEqual(h.calls.opened, []);
  });

  it('GLM F1, Astra F5: a proposal the server refused as shared opens nothing', async () => {
    const h = harness();
    const tap: WatchVideoTap = { ...discoverTap(), plan: { kind: 'youtube', source: youtube } };
    const run = runWatchVideoTap(tap, h.depsFor('A'));
    h.lookupAnswer.resolve({ ...miss, shared: true });
    await run;
    assert.equal(h.calls.paused, 0);
    assert.deepEqual(h.calls.opened, []);
    assert.deepEqual(h.calls.hud, [NO_VIDEO_NOTICE]);
  });
});

describe('Watch Video launch: round 2 review (Astra F14)', () => {
  const pending: VideoLookupAnswer = { offsets: [], youtubeChapters: [], retryLater: true, pending: true };

  it('a video only the notes name waits while the server, still working, has not named it', async () => {
    const h = harness();
    const tap: WatchVideoTap = { ...discoverTap(), plan: { kind: 'youtube', source: youtube, fromNotes: true } };
    const run = runWatchVideoTap(tap, h.depsFor('A'));
    h.lookupAnswer.resolve(pending);
    await run;
    assert.deepEqual([h.calls.paused, h.calls.opened, h.calls.hud], [0, [], [VIDEO_NOT_READY_NOTICE]]);
  });

  it('opens it when the server named it, when the request failed, or when the feed declares it', async () => {
    const cases: [WatchVideoPlan, VideoLookupAnswer][] = [
      [{ kind: 'youtube', source: youtube, fromNotes: true }, { ...pending, videoId: YT_ID }],
      [{ kind: 'youtube', source: youtube, fromNotes: true }, { offsets: [], youtubeChapters: [], retryLater: true }],
      [{ kind: 'youtube', source: youtube }, pending],
    ];
    for (const [plan, answer] of cases) {
      const h = harness();
      const run = runWatchVideoTap({ ...discoverTap(), plan }, h.depsFor('A'));
      h.lookupAnswer.resolve(answer);
      await run;
      assert.equal(h.calls.opened.length, 1, JSON.stringify(answer));
    }
  });
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parsePodcastFeedXml } from '../parser/feedParser';
import {
  buildExternalVideoUrl,
  extractSpotifyEpisodeId,
  extractVideoLinksFromShowNotes,
  extractYoutubeVideoId,
  findEpisodeVideoSources,
  hasNativeAlternateMedia,
  pickPrimaryVideoSource,
  showNotesVideosSharedInFeed,
} from '../playback/videoSources';
import {
  applyVideoNudgeOffset,
  formatVideoOffsetLabel,
  mapAudioToVideoSec,
  matchLocalChaptersToYoutube,
  nudgeVideoLaunchTiming,
  startVideoLaunchTiming,
  validateVideoChapterOffsets,
} from '../playback/videoTimeMap';
import {
  canRequestVideoAlignment,
  fetchVideoAlignment,
  DISCOVERED_VIDEO_TTL_MS,
  FOUND_ALIGN_TTL_MS,
  MAX_CACHED_ALIGN_ENTRIES,
  MAX_CACHED_SHOW_MISS_ENTRIES,
  parseStoredShowVideoOffsets,
  parseStoredVideoAlignCache,
  parseStoredVideoShowMisses,
  pruneVideoAlignCache,
  pruneVideoShowMisses,
  VIDEO_SHOW_MISS_COOLDOWN_MS,
  VIDEO_SHOW_MISS_THRESHOLD,
} from '../playback/videoAlignClient';
import { restoredEpisodeGuid } from '../notes/archiveIdentity';
import { ARCHIVE_PLAYBACK_PODCAST_ID } from '../notes/archivePlayback';

const YT_ID = 'dQw4w9WgXcQ';
const YT_ID_2 = 'abc123XYZ_-';
const SP_ID = '4rOoJ6Egrf8K2IrywzwOMk';

describe('feedParser podcast:alternateEnclosure video priority and podcast:contentLink', () => {
  it('prefers video/mp4 over HLS over other video types, and parses podcast:contentLink', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0">
  <channel>
    <title>Video Show</title>
    <item>
      <guid>ep-1</guid>
      <title>Episode 1</title>
      <enclosure url="https://cdn.example.com/ep1.mp3" type="audio/mpeg" length="12345" />
      <podcast:alternateEnclosure type="application/x-mpegurl" bitrate="5000000">
        <podcast:source uri="https://cdn.example.com/ep1/master.m3u8" />
      </podcast:alternateEnclosure>
      <podcast:alternateEnclosure type="video/mp4" bitrate="2500000">
        <podcast:source uri="https://cdn.example.com/ep1-720p.mp4" />
      </podcast:alternateEnclosure>
      <podcast:alternateEnclosure type="video/webm" bitrate="8000000">
        <podcast:source uri="https://cdn.example.com/ep1.webm" />
      </podcast:alternateEnclosure>
      <podcast:contentLink href="https://youtu.be/${YT_ID}">Watch on YouTube</podcast:contentLink>
      <podcast:contentLink href="javascript:alert(1)">Ignore</podcast:contentLink>
    </item>
    <item>
      <guid>ep-2</guid>
      <title>Episode 2 (HLS only)</title>
      <enclosure url="https://cdn.example.com/ep2.mp3" type="audio/mpeg" length="12345" />
      <podcast:alternateEnclosure type="application/vnd.apple.mpegurl">
        <podcast:source uri="https://cdn.example.com/ep2/index.m3u8" />
      </podcast:alternateEnclosure>
      <podcast:alternateEnclosure type="video/webm" bitrate="8000000">
        <podcast:source uri="https://cdn.example.com/ep2.webm" />
      </podcast:alternateEnclosure>
    </item>
  </channel>
</rss>`;
    const parsed = parsePodcastFeedXml(xml, 'https://feeds.example.com/show.xml');
    assert.equal(parsed.episodes.length, 2);
    assert.equal(parsed.episodes[0].alternateMediaUrl, 'https://cdn.example.com/ep1-720p.mp4');
    assert.equal(parsed.episodes[0].alternateMediaType, 'video');
    assert.deepEqual(parsed.episodes[0].contentLinks, [
      { href: `https://youtu.be/${YT_ID}`, label: 'Watch on YouTube' },
    ]);
    assert.equal(parsed.episodes[1].alternateMediaUrl, 'https://cdn.example.com/ep2/index.m3u8');
    assert.equal(parsed.episodes[1].alternateMediaType, 'video');
  });
});

describe('videoSources extraction and strict URL validation', () => {
  it('extracts valid YouTube and Spotify episode IDs and rejects malformed or shorts URLs', () => {
    const validYt = [
      `https://www.youtube.com/watch?v=${YT_ID}&feature=share`,
      `https://youtu.be/${YT_ID}?t=45`,
      `https://youtube.com/live/${YT_ID}`,
      `https://m.youtube.com/watch?v=${YT_ID}`,
      `https://music.youtube.com/watch?v=${YT_ID}`,
    ];
    for (const url of validYt) {
      assert.equal(extractYoutubeVideoId(url), YT_ID, `should extract from ${url}`);
    }

    const invalidYt = [
      `https://www.youtube.com/shorts/${YT_ID}`,
      'https://www.youtube.com/watch?v=short',
      'https://notyoutube.com/watch?v=dQw4w9WgXcQ',
      'https://user:pass@youtu.be/dQw4w9WgXcQ',
      'javascript:alert(1)',
    ];
    for (const url of invalidYt) {
      assert.equal(extractYoutubeVideoId(url), null, `should reject ${url}`);
    }

    assert.equal(extractSpotifyEpisodeId(`https://open.spotify.com/episode/${SP_ID}?si=abc`), SP_ID);
    assert.equal(extractSpotifyEpisodeId(`https://open.spotify.com/intl-de/episode/${SP_ID}`), SP_ID);
    assert.equal(extractSpotifyEpisodeId('https://open.spotify.com/show/4rOoJ6Egrf8K2IrywzwOMk'), null);
    assert.equal(extractSpotifyEpisodeId('https://open.spotify.com/episode/tooShort'), null);
  });

  it('extracts memoized show-notes links preferring YouTube over Spotify and prioritizes RSS video', () => {
    const html = `<p>Listen on <a href="https://open.spotify.com/episode/${SP_ID}">Spotify</a> or watch <a href="https://youtube.com/watch?v=${YT_ID}">YouTube</a>.</p>`;
    const first = extractVideoLinksFromShowNotes(html, '');
    const second = extractVideoLinksFromShowNotes(html, '');
    assert.equal(first, second, 'identical inputs must hit memo cache');
    assert.equal(first.length, 2);
    assert.equal(first[0].kind, 'youtube');
    assert.equal(first[1].kind, 'spotify');

    const ep = {
      mediaType: 'audio' as const,
      alternateMediaUrl: 'https://cdn.example.com/video.mp4',
      alternateMediaType: 'video' as const,
      alternateMimeType: 'video/mp4',
      contentLinks: [{ href: `https://youtu.be/${YT_ID_2}`, label: 'YouTube' }],
      descriptionHtml: html,
      description: '',
    };
    const all = findEpisodeVideoSources(ep);
    assert.deepEqual(
      all.map((s) => s.kind),
      ['rss_video', 'youtube', 'youtube', 'spotify']
    );
    assert.equal(pickPrimaryVideoSource(ep, false)?.kind, 'rss_video');
    assert.equal(pickPrimaryVideoSource(ep, true)?.youtubeVideoId, YT_ID_2);

    assert.equal(
      buildExternalVideoUrl({ kind: 'youtube', url: '', youtubeVideoId: YT_ID }, 754.9),
      `https://youtu.be/${YT_ID}?t=754`
    );
    assert.equal(
      buildExternalVideoUrl({ kind: 'spotify', url: '', spotifyEpisodeId: SP_ID }, -5),
      `https://open.spotify.com/episode/${SP_ID}?t=0`
    );
  });
});

describe('videoTimeMap timestamp mapping, nudges, and local chapter matching', () => {
  it('maps audio time using chapter offsets when present, plus the nudge, minus 3s lead', () => {
    const offsets = [
      { audioStartSec: 0, videoStartSec: 0 },
      { audioStartSec: 345, videoStartSec: 300 },
      { audioStartSec: 1260, videoStartSec: 1200 },
    ];
    // Inside chapter 2 (audio 400s -> delta -45s -> 355s - 3s lead = 352s)
    assert.equal(mapAudioToVideoSec({ audioPositionSec: 400, chapterOffsets: offsets }), 352);
    // Inside chapter 3 (audio 1300s -> delta -60s -> 1240s - 3s lead = 1237s)
    assert.equal(mapAudioToVideoSec({ audioPositionSec: 1300, chapterOffsets: offsets }), 1237);
    // Without chapters: the nudge (the show offset) -30s, minus 3s lead
    assert.equal(mapAudioToVideoSec({ audioPositionSec: 200, nudgeSec: -30 }), 167);
    // Clamped at 0
    assert.equal(mapAudioToVideoSec({ audioPositionSec: 2, nudgeSec: 0 }), 0);
  });

  it('nudges per-show offset in the right direction for video_ahead vs video_behind', () => {
    assert.equal(applyVideoNudgeOffset(0, 'video_ahead'), -10);
    assert.equal(applyVideoNudgeOffset(-10, 'video_ahead'), -20);
    assert.equal(applyVideoNudgeOffset(0, 'video_behind'), 10);
    assert.equal(formatVideoOffsetLabel(-20), '-20s');
    assert.equal(formatVideoOffsetLabel(10), '+10s');
    assert.equal(formatVideoOffsetLabel(0), '0s');
  });

  it('matches local RSS chapters against YouTube chapters deterministically and validates bounds', () => {
    const rss = [
      { startMs: 0, title: 'Intro' },
      { startMs: 340_000, title: 'Building Calm Software' },
      { startMs: 1_250_000, title: 'Mobile Audio Engine' },
      { startMs: 2_160_000, title: 'Closing Notes' },
    ];
    const yt = [
      { startSec: 0, title: 'Intro' },
      { startSec: 300, title: 'Building Calm Software' },
      { startSec: 1200, title: 'Mobile Audio Engine' },
      { startSec: 2100, title: 'Closing Notes' },
    ];
    const matched = matchLocalChaptersToYoutube(rss, yt);
    assert.equal(matched.length, 4);
    assert.deepEqual(matched[2], { audioStartSec: 1250, videoStartSec: 1200 });

    // Huge jump rejected
    assert.deepEqual(
      validateVideoChapterOffsets([
        { audioStartSec: 100, videoStartSec: 100 },
        { audioStartSec: 200, videoStartSec: 600 },
      ]),
      []
    );
  });
});

describe('videoAlignClient privacy gate, fetch fallback, and storage sanitization', () => {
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
  };

  it('allows alignment only for public non-imported non-archive episodes with valid YouTube IDs', () => {
    const ok = canRequestVideoAlignment({ episode: publicEp, podcast: publicPod, videoId: YT_ID });
    assert.equal(ok.allowed, true);
    if (ok.allowed) assert.match(ok.episodeKey, /^[a-f0-9]{64}$/);

    const blockedCases = [
      { episode: publicEp, podcast: { ...publicPod, isImportedMedia: true }, videoId: YT_ID },
      { episode: publicEp, podcast: { ...publicPod, settings: { username: 'u' } }, videoId: YT_ID },
      { episode: publicEp, podcast: { ...publicPod, settings: { hasPassword: true } }, videoId: YT_ID },
      {
        episode: publicEp,
        podcast: { ...publicPod, feedUrl: 'https://www.patreon.com/rss/member' },
        videoId: YT_ID,
      },
      {
        episode: publicEp,
        podcast: { ...publicPod, feedUrl: 'https://feeds.example.com/rss?token=secret' },
        videoId: YT_ID,
      },
      {
        episode: { ...publicEp, guid: restoredEpisodeGuid('a'.repeat(64)) },
        podcast: publicPod,
        videoId: YT_ID,
      },
      {
        episode: { ...publicEp, podcastId: ARCHIVE_PLAYBACK_PODCAST_ID },
        podcast: publicPod,
        videoId: YT_ID,
      },
      { episode: publicEp, podcast: publicPod, videoId: 'invalid' },
    ];
    for (const c of blockedCases) {
      assert.equal(canRequestVideoAlignment(c).allowed, false);
    }
  });

  it('fetches and validates server alignment and falls back silently on network/500 errors', async () => {
    const key = 'a'.repeat(64);
    const named = { feedUrl: publicPod.feedUrl, guid: publicEp.guid };
    const ok = await fetchVideoAlignment({
      episodeKey: key,
      ...named,
      videoId: YT_ID,
      apiBaseUrl: 'https://spruceapp.fm/api/notes',
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            available: true,
            offsets: [
              { audioStartSec: 340, videoStartSec: 300 },
              { audioStartSec: 1245, videoStartSec: 1200 },
            ],
            youtubeChapters: [
              { startSec: 0, title: 'Intro' },
              { startSec: 300, title: 'Topic A' },
              { startSec: 1200, title: 'Topic B' },
            ],
          }),
          { status: 200 }
        )) as typeof fetch,
    });
    assert.equal(ok.available, true);
    assert.equal(ok.offsets.length, 2);
    assert.equal(ok.youtubeChapters.length, 3);
    assert.equal(ok.transientFailure, undefined);

    const errRes = await fetchVideoAlignment({
      episodeKey: key,
      ...named,
      videoId: YT_ID,
      fetchImpl: (async () => {
        throw new Error('offline');
      }) as typeof fetch,
    });
    assert.equal(errRes.available, false);
    assert.equal(errRes.transientFailure, true);
  });

  it('sanitizes stored per-show offsets and bounds on-device align cache', () => {
    assert.deepEqual(
      parseStoredShowVideoOffsets({ p1: -20, p2: 99999, p3: 0, p4: 'bad' }),
      { p1: -20, p2: 3600 }
    );
    assert.equal(MAX_CACHED_ALIGN_ENTRIES, 1_000);
    assert.equal(FOUND_ALIGN_TTL_MS, 7 * 24 * 60 * 60 * 1000);
    assert.equal(DISCOVERED_VIDEO_TTL_MS, 90 * 24 * 60 * 60 * 1000);
    const huge: Record<string, { available: boolean; offsets: []; youtubeChapters: []; cachedAt: number }> = {};
    const total = MAX_CACHED_ALIGN_ENTRIES + 50;
    for (let i = 0; i < total; i += 1) {
      huge[`k${i}`] = { available: false, offsets: [], youtubeChapters: [], cachedAt: i };
    }
    const pruned = pruneVideoAlignCache(huge);
    assert.equal(Object.keys(pruned).length, MAX_CACHED_ALIGN_ENTRIES);
    assert.ok(pruned[`k${total - 1}`]);
    assert.equal(pruned.k0, undefined);
    assert.deepEqual(parseStoredVideoAlignCache('bad'), {});

    // A7: persisted discoveredOnly survives serialization only on unaligned hits with a valid videoId
    const parsedDiscovered = parseStoredVideoAlignCache({
      disc: { available: false, videoId: YT_ID, discoveredOnly: true, offsets: [], youtubeChapters: [], cachedAt: 100 },
      aligned: {
        available: true,
        videoId: YT_ID,
        discoveredOnly: true,
        offsets: [
          { audioStartSec: 0, videoStartSec: 0 },
          { audioStartSec: 120, videoStartSec: 110 },
        ],
        youtubeChapters: [],
        cachedAt: 200,
      },
      miss: { available: false, discoveredOnly: true, offsets: [], youtubeChapters: [], cachedAt: 300 },
    });
    assert.equal(parsedDiscovered.disc?.discoveredOnly, true);
    assert.equal(parsedDiscovered.aligned?.discoveredOnly, undefined);
    assert.equal(parsedDiscovered.miss?.discoveredOnly, undefined);

    // A7: show-level miss cooldown parsing and pruning
    assert.equal(VIDEO_SHOW_MISS_THRESHOLD, 3);
    assert.equal(VIDEO_SHOW_MISS_COOLDOWN_MS, 14 * 24 * 60 * 60 * 1000);
    assert.deepEqual(parseStoredVideoShowMisses('bad'), {});
    const now = Date.UTC(2026, 11, 20);
    const rawShows: Record<string, unknown> = {
      expired: { missEpisodeKeys: ['a'.repeat(64)], cooledUntilMs: now - 1, updatedAt: now - 1000 },
      active: {
        missEpisodeKeys: ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)],
        cooledUntilMs: now + 60_000,
        updatedAt: now - 1000,
      },
      garbage: { missEpisodeKeys: ['not-a-key'], cooledUntilMs: 0, updatedAt: now },
    };
    const parsedShows = pruneVideoShowMisses(parseStoredVideoShowMisses(rawShows), now);
    assert.equal(parsedShows.expired, undefined);
    assert.equal(parsedShows.garbage, undefined);
    assert.equal(parsedShows.active?.missEpisodeKeys.length, 3);
    const tooManyShows: Record<string, { missEpisodeKeys: string[]; cooledUntilMs: number; updatedAt: number }> = {};
    for (let i = 0; i < MAX_CACHED_SHOW_MISS_ENTRIES + 20; i += 1) {
      const updatedAt = now - (MAX_CACHED_SHOW_MISS_ENTRIES + 20 - i);
      tooManyShows[`show-${i}`] = {
        missEpisodeKeys: ['a'.repeat(64)],
        cooledUntilMs: updatedAt + VIDEO_SHOW_MISS_COOLDOWN_MS,
        updatedAt,
      };
    }
    const boundedShows = pruneVideoShowMisses(tooManyShows, now);
    assert.equal(Object.keys(boundedShows).length, MAX_CACHED_SHOW_MISS_ENTRIES);
    assert.equal(boundedShows['show-0'], undefined);
    assert.ok(boundedShows[`show-${MAX_CACHED_SHOW_MISS_ENTRIES + 19}`]);
  });
});

describe('Watch Video review fixes: sources, formats, chapters and offsets', () => {
  it('never returns another episode\'s links for look-alike show notes', () => {
    const head = `<p>${'Shared intro for every episode of the show. '.repeat(3)}</p>`;
    const tail = `<p>${'Shared footer with sponsor links and credits. '.repeat(3)}</p>`;
    const notesA = `${head} Episode 101 https://youtu.be/${YT_ID} ${tail}`;
    const notesB = `${head} Episode 102 https://youtu.be/${YT_ID_2} ${tail}`;
    assert.equal(notesA.length, notesB.length);
    assert.equal(extractVideoLinksFromShowNotes(notesA, notesA)[0]?.youtubeVideoId, YT_ID);
    assert.equal(extractVideoLinksFromShowNotes(notesB, notesB)[0]?.youtubeVideoId, YT_ID_2);
  });

  it('lets an explicit content link outrank a show-notes link of another platform', () => {
    const ep = {
      mediaType: 'audio' as const,
      contentLinks: [{ href: `https://open.spotify.com/episode/${SP_ID}`, label: 'Watch' }],
      descriptionHtml: `<p>Our old interview: <a href="https://youtu.be/${YT_ID}">YouTube</a></p>`,
      description: '',
    };
    assert.equal(pickPrimaryVideoSource(ep, false)?.kind, 'spotify');
    const notesOnly = { ...ep, contentLinks: undefined };
    assert.equal(pickPrimaryVideoSource(notesOnly, false)?.youtubeVideoId, YT_ID);
  });

  it('ranks an untyped WebM or HLS stream by its real format, below a typed MP4', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0" xmlns:media="http://search.yahoo.com/mrss/">
  <channel>
    <title>Video Show</title>
    <item>
      <guid>webm-vs-hls</guid>
      <title>WebM next to HLS</title>
      <enclosure url="https://cdn.example.com/a1.mp3" type="audio/mpeg" length="1" />
      <media:content url="https://cdn.example.com/a1.webm" medium="video" bitrate="8000000" />
      <podcast:alternateEnclosure type="application/x-mpegurl" bitrate="1000000">
        <podcast:source uri="https://cdn.example.com/a1/master.m3u8" />
      </podcast:alternateEnclosure>
    </item>
    <item>
      <guid>untyped-hls-vs-mp4</guid>
      <title>Untyped HLS next to MP4</title>
      <enclosure url="https://cdn.example.com/a2.mp3" type="audio/mpeg" length="1" />
      <media:content url="https://cdn.example.com/a2/master.m3u8" medium="video" bitrate="9000000" />
      <podcast:alternateEnclosure type="video/mp4; codecs=avc1" bitrate="1000000">
        <podcast:source uri="https://cdn.example.com/a2-720p.mp4" />
      </podcast:alternateEnclosure>
    </item>
  </channel>
</rss>`;
    const parsed = parsePodcastFeedXml(xml, 'https://feeds.example.com/show.xml');
    assert.equal(parsed.episodes[0].alternateMediaUrl, 'https://cdn.example.com/a1/master.m3u8');
    assert.equal(parsed.episodes[1].alternateMediaUrl, 'https://cdn.example.com/a2-720p.mp4');
  });

  it('matches local chapters when the YouTube chapters arrive out of order', () => {
    const rss = [
      { startMs: 0, title: 'Intro' },
      { startMs: 340_000, title: 'Building Calm Software' },
      { startMs: 1_250_000, title: 'Mobile Audio Engine' },
    ];
    const yt = [
      { startSec: 1200, title: 'Mobile Audio Engine' },
      { startSec: 0, title: 'Intro' },
      { startSec: 300, title: 'Building Calm Software' },
    ];
    assert.equal(matchLocalChaptersToYoutube(rss, yt).length, 3);
  });

  it('rejects offsets past a day, so no video opens far beyond its end', () => {
    assert.deepEqual(
      validateVideoChapterOffsets([
        { audioStartSec: 0, videoStartSec: 9_999_999 },
        { audioStartSec: 100, videoStartSec: 10_000_099 },
      ]),
      []
    );
  });

  it('moves a chapter-aligned video by the nudge, relative to the aligned time', () => {
    const offsets = [
      { audioStartSec: 0, videoStartSec: 0 },
      { audioStartSec: 345, videoStartSec: 300 },
    ];
    // Aligned: 400 - 45 - 3 = 352. "Video ahead" (-10 s) reopens 10 s earlier, not 35 s later.
    const launch = startVideoLaunchTiming(offsets, 30);
    assert.equal(mapAudioToVideoSec({ audioPositionSec: 400, ...launch }), 352);
    const nudged = nudgeVideoLaunchTiming(launch, 'video_ahead');
    assert.equal(mapAudioToVideoSec({ audioPositionSec: 400, ...nudged }), 342);
    assert.equal(nudged.savesShowOffset, false);
    // Without chapters the show's remembered offset applies and the nudge is saved for the show.
    const plain = startVideoLaunchTiming([], 30);
    assert.equal(mapAudioToVideoSec({ audioPositionSec: 400, ...plain }), 427);
    assert.equal(nudgeVideoLaunchTiming(plain, 'video_behind').nudgeSec, 40);
    assert.equal(plain.savesShowOffset, true);
  });
});

describe('Watch Video round 2: watch pages and dual-format episodes', () => {
  it('never takes a YouTube watch page as the alternate stream, and offers it as an external video', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0">
  <channel>
    <title>Audio Show</title>
    <item>
      <guid>yt-alternate</guid>
      <title>YouTube as alternate</title>
      <enclosure url="https://cdn.example.com/a1.mp3" type="audio/mpeg" length="1" />
      <podcast:alternateEnclosure type="video/mp4">
        <podcast:source uri="https://www.youtube.com/watch?v=${YT_ID}" />
      </podcast:alternateEnclosure>
    </item>
  </channel>
</rss>`;
    const episode = parsePodcastFeedXml(xml, 'https://feeds.example.com/show.xml').episodes[0];
    assert.equal(episode.alternateMediaUrl, undefined);
    assert.equal(hasNativeAlternateMedia(episode), false);
    const sources = findEpisodeVideoSources(episode);
    assert.deepEqual(sources.map((s) => s.kind), ['youtube']);
    assert.equal(sources[0].youtubeVideoId, YT_ID);
  });

  it('reads a stored watch-page alternate as the external video, never a stream to switch to', () => {
    const stored = {
      mediaType: 'audio' as const,
      mediaUrl: 'https://cdn.example.com/a1.mp3',
      alternateMediaType: 'video' as const,
      alternateMediaUrl: `https://youtu.be/${YT_ID}`,
      alternateMimeType: 'video/mp4',
    };
    assert.equal(hasNativeAlternateMedia(stored), false);
    assert.deepEqual(findEpisodeVideoSources(stored).map((s) => s.kind), ['youtube']);
    const channelPage = { ...stored, alternateMediaUrl: 'https://www.youtube.com/@show' };
    assert.equal(hasNativeAlternateMedia(channelPage), false);
    assert.deepEqual(findEpisodeVideoSources(channelPage), []);
    const realStream = { ...stored, alternateMediaUrl: 'https://cdn.example.com/a1.mp4' };
    assert.equal(hasNativeAlternateMedia(realStream), true);
  });

  it('a refreshed feed\'s video beats a watch-page alternate an older parse kept', () => {
    const YT_ID_3 = 'zyx987ABC_-';
    const upgraded = {
      mediaType: 'audio' as const,
      mediaUrl: 'https://cdn.example.com/a1.mp3',
      alternateMediaType: 'video' as const,
      alternateMediaUrl: `https://www.youtube.com/watch?v=${YT_ID}`,
      descriptionHtml: `<p>Our last interview: https://youtu.be/${YT_ID_3}</p>`,
    };
    const ids = (episode: Parameters<typeof findEpisodeVideoSources>[0]) =>
      findEpisodeVideoSources(episode).map((s) => s.youtubeVideoId);
    assert.deepEqual(ids(upgraded), [YT_ID, YT_ID_3], 'before a refresh it still beats show-notes links');
    const corrected = { ...upgraded, contentLinks: [{ href: `https://youtu.be/${YT_ID_2}`, label: 'YouTube' }] };
    assert.equal(pickPrimaryVideoSource(corrected, false)?.youtubeVideoId, YT_ID_2);
    assert.deepEqual(ids(corrected), [YT_ID_2, YT_ID, YT_ID_3]);
  });

  it('offers a video episode\'s own stream again in Audio Only, and nothing new while it plays', () => {
    const dualFormat = {
      mediaType: 'video' as const,
      mediaUrl: 'https://cdn.example.com/show/ep1.mp4',
      alternateMediaType: 'audio' as const,
      alternateMediaUrl: 'https://cdn.example.com/show/ep1.mp3',
    };
    const sources = findEpisodeVideoSources(dualFormat);
    assert.deepEqual(sources, [{ kind: 'rss_video', url: dualFormat.mediaUrl }]);
    assert.equal(pickPrimaryVideoSource(dualFormat, false)?.kind, 'rss_video');
    assert.equal(pickPrimaryVideoSource(dualFormat, true), null);
    const videoOnly = { mediaType: 'video' as const, mediaUrl: 'https://cdn.example.com/show/ep2.mp4' };
    assert.deepEqual(findEpisodeVideoSources(videoOnly), [], 'no audio variant to switch from');
  });
});

describe('Watch Video final check: the episode\'s own link and notes in reading order (F7, F8)', () => {
  const THIS_EPISODE = 'abcdefghijk';
  const PREVIOUS = '12345678901';

  it('ranks the item\'s own YouTube link above a show-notes link to another video (F7)', () => {
    const episode = {
      mediaType: 'audio' as const,
      link: `https://www.youtube.com/watch?v=${THIS_EPISODE}`,
      descriptionHtml: `<p>Last week: <a href="https://youtu.be/${PREVIOUS}">previous episode</a></p>`,
    };
    assert.equal(pickPrimaryVideoSource(episode)?.youtubeVideoId, THIS_EPISODE);
    const ids = findEpisodeVideoSources(episode).map((s) => s.youtubeVideoId);
    assert.deepEqual(ids, [THIS_EPISODE, PREVIOUS]);
  });

  it('keeps an item link that is no video out, and ranks the item link above a content link (server order)', () => {
    const page = { mediaType: 'audio' as const, link: 'https://show.example.com/ep1' };
    assert.deepEqual(findEpisodeVideoSources(page), []);
    const declared = {
      mediaType: 'audio' as const,
      link: `https://youtu.be/${THIS_EPISODE}`,
      contentLinks: [{ href: `https://youtu.be/${YT_ID}` }],
    };
    assert.deepEqual(findEpisodeVideoSources(declared).map((s) => s.youtubeVideoId), [THIS_EPISODE, YT_ID]);
  });

  it('reads show-notes links in the order they appear, plain text and HTML alike (F8)', () => {
    const html = `<p>Watch this episode: https://youtu.be/${THIS_EPISODE}</p>` +
      `<p><a href="https://youtu.be/${PREVIOUS}">Previous episode</a></p>`;
    assert.deepEqual(extractVideoLinksFromShowNotes(html, '').map((s) => s.youtubeVideoId), [THIS_EPISODE, PREVIOUS]);
    const hrefFirst = `<a href="https://youtu.be/${PREVIOUS}">Previous</a> then https://youtu.be/${THIS_EPISODE}`;
    assert.deepEqual(extractVideoLinksFromShowNotes(hrefFirst, '').map((s) => s.youtubeVideoId), [PREVIOUS, THIS_EPISODE]);
  });
});

describe('Watch Video: the same source order as the server (final check F7 parity)', () => {
  const ALT = 'altVideo001';
  const LINK = 'linkVideo01';
  const CONTENT = 'contentLnk1';
  const NOTES = 'notesVideo1';
  const feed = (alternateUri: string, extra = '') => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0">
  <channel><title>Show</title>
    <item>
      <guid>parity-1</guid><title>Episode</title>
      <link>https://youtu.be/${LINK}</link>
      <description>Last week: https://youtu.be/${NOTES}</description>
      <enclosure url="https://cdn.example.com/ep1.mp3" type="audio/mpeg" length="1" />
      <podcast:alternateEnclosure type="video/mp4"><podcast:source uri="${alternateUri}" /></podcast:alternateEnclosure>
      <podcast:contentLink href="https://youtu.be/${CONTENT}">Watch</podcast:contentLink>${extra}
    </item>
  </channel>
</rss>`;
  const episodeOf = (xml: string) => parsePodcastFeedXml(xml, 'https://feeds.example.com/show.xml').episodes[0];
  const youtubeIds = (episode: Parameters<typeof findEpisodeVideoSources>[0]) =>
    findEpisodeVideoSources(episode).flatMap((s) => (s.youtubeVideoId ? [s.youtubeVideoId] : []));

  it('ranks alternate enclosure, item link, content link, then show notes, as the server does', () => {
    const episode = episodeOf(feed(`https://www.youtube.com/watch?v=${ALT}`));
    // notes-server/videoFeedReader.mjs:168-178 (`readItemVideoIds`) reads this item as
    // [podcast:source, <link>, podcast:contentLink, show notes]: its first pick is ALT.
    assert.deepEqual(youtubeIds(episode), [ALT, LINK, CONTENT, NOTES]);
    assert.equal(pickPrimaryVideoSource(episode)?.youtubeVideoId, ALT);
    const stored = JSON.parse(JSON.stringify(episode)) as typeof episode;
    assert.equal(pickPrimaryVideoSource(stored)?.youtubeVideoId, ALT, 'the order survives storage');
  });

  it('keeps an alternate page first when a content link names it too', () => {
    const episode = episodeOf(feed(`https://youtu.be/${ALT}`, `<podcast:contentLink href="https://youtu.be/${ALT}">Video</podcast:contentLink>`));
    assert.deepEqual(youtubeIds(episode), [ALT, LINK, CONTENT, NOTES]);
  });

  it('ranks a 1.0.3 stored watch-page alternate right after the feed\'s declared links', () => {
    const legacy = {
      mediaType: 'audio' as const,
      alternateMediaUrl: `https://www.youtube.com/watch?v=${ALT}`,
      alternateMediaType: 'video' as const,
      link: `https://youtu.be/${LINK}`,
      contentLinks: [{ href: `https://youtu.be/${CONTENT}` }],
      description: `https://youtu.be/${NOTES}`,
    };
    assert.deepEqual(youtubeIds(legacy), [LINK, CONTENT, ALT, NOTES]);
  });
});

describe('Watch Video final check round 5: privacy embeds and Atom links name the episode (Astra F4, F5)', () => {
  const CURRENT = 'currentVid1';
  const PREVIOUS = 'previousVi1';
  const FEED_URL = 'https://feeds.example.com/show.xml';

  it('reads a youtube-nocookie embed as YouTube, as the server does (youtubeChapters.mjs:153)', () => {
    for (const host of ['youtube-nocookie.com', 'www.youtube-nocookie.com']) {
      assert.equal(extractYoutubeVideoId(`https://${host}/embed/${CURRENT}?start=30`), CURRENT);
      assert.equal(extractYoutubeVideoId(`https://${host}/watch?v=${CURRENT}`), null, 'embed path only');
      assert.equal(extractYoutubeVideoId(`https://${host}/v/${CURRENT}`), null, 'embed path only');
    }
    assert.equal(extractYoutubeVideoId(`https://evil-youtube-nocookie.com/embed/${CURRENT}`), null);
  });

  it('picks the current episode\'s privacy embed over a previous episode in the notes', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0">
  <channel><title>Show</title>
    <item>
      <guid>nocookie-1</guid><title>Episode</title>
      <description>Last week: https://youtu.be/${PREVIOUS}</description>
      <enclosure url="https://cdn.example.com/ep1.mp3" type="audio/mpeg" length="1" />
      <podcast:alternateEnclosure type="video/mp4">
        <podcast:source uri="https://www.youtube-nocookie.com/embed/${CURRENT}" />
      </podcast:alternateEnclosure>
    </item>
  </channel>
</rss>`;
    const episode = parsePodcastFeedXml(xml, FEED_URL).episodes[0];
    assert.equal(hasNativeAlternateMedia(episode), false);
    assert.equal(pickPrimaryVideoSource(episode)?.youtubeVideoId, CURRENT);
  });

  const atomFeed = (links: string, content = `Last week: https://youtu.be/${PREVIOUS}`) => `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Atom Show</title>
  <entry>
    <id>urn:ep:1</id><title>Episode</title><updated>2026-12-01T00:00:00Z</updated>
    <link rel="enclosure" href="https://cdn.example.com/a1.mp3" type="audio/mpeg" length="1" />
    ${links}
    <content type="html">${content}</content>
  </entry>
</feed>`;
  const atomEpisode = (links: string, content?: string) => parsePodcastFeedXml(atomFeed(links, content), FEED_URL).episodes[0];

  it('keeps an Atom entry\'s alternate link and ranks it as the item link, above the notes', () => {
    const episode = atomEpisode(`<link rel="alternate" href="https://www.youtube.com/watch?v=${CURRENT}" />`);
    assert.equal(episode.link, `https://www.youtube.com/watch?v=${CURRENT}`);
    assert.deepEqual(findEpisodeVideoSources(episode).map((s) => s.youtubeVideoId), [CURRENT, PREVIOUS]);
    assert.equal(pickPrimaryVideoSource(episode)?.youtubeVideoId, CURRENT);
  });

  it('reads the first rel-less or alternate link, as the server does, resolved against the feed', () => {
    const relative = atomEpisode(`<link rel="self" href="https://feeds.example.com/e/1.xml" /><link href="/episodes/1" />`);
    assert.equal(relative.link, 'https://feeds.example.com/episodes/1');
    const upper = atomEpisode(`<link rel="ALTERNATE" href="https://youtu.be/${CURRENT}" />`);
    assert.equal(upper.link, `https://youtu.be/${CURRENT}`);
    const none = atomEpisode(`<link rel="related" href="https://youtu.be/${CURRENT}" />`);
    assert.equal(none.link, undefined);
  });
});

describe('Watch Video round 7: a playlist link names no episode video (Astra r6 F4, r7 F2; r6 F5)', () => {
  const PLAYLIST_START = 'playStart01';
  const PREVIOUS = 'previousVi1';
  const OWN_1 = 'ownVideo001';
  const OWN_2 = 'ownVideo002';
  const FEED_URL = 'https://feeds.example.com/show.xml';
  const playlistPage = (index: number) => `https://www.youtube.com/watch?v=${PLAYLIST_START}&amp;list=PLshow&amp;index=${index}`;
  const firstPicks = (xml: string) =>
    parsePodcastFeedXml(xml, FEED_URL).episodes.map((episode) => pickPrimaryVideoSource(episode)?.youtubeVideoId);
  const rss = (items: string) => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Show</title>${items}</channel></rss>`;
  const item = (n: number, tags: string) => `
    <item>
      <guid>rss-${n}</guid><title>Episode ${n}</title>${tags}
      <description>Last week: https://youtu.be/${PREVIOUS}</description>
      <enclosure url="https://cdn.example.com/r${n}.mp3" type="audio/mpeg" length="1" />
    </item>`;
  const alternate = (url: string) =>
    `<podcast:alternateEnclosure type="video/mp4"><podcast:source uri="${url}" /></podcast:alternateEnclosure>`;
  const contentLink = (url: string) => `<podcast:contentLink href="${url}">Watch</podcast:contentLink>`;

  it('opens each Atom entry\'s own video, never the playlist its alternate link names (r6 F4)', () => {
    const entry = (n: number, own: string) => `
  <entry>
    <id>urn:ep:${n}</id><title>Episode ${n}</title><updated>2026-12-0${n}T00:00:00Z</updated>
    <link rel="enclosure" href="https://cdn.example.com/a${n}.mp3" type="audio/mpeg" length="1" />
    <link rel="alternate" href="${playlistPage(n)}" />
    <podcast:contentLink href="https://youtu.be/${own}">Watch</podcast:contentLink>
  </entry>`;
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:podcast="https://podcastindex.org/namespace/1.0">
  <title>Atom Show</title>${entry(1, OWN_1)}${entry(2, OWN_2)}
</feed>`;
    assert.deepEqual(firstPicks(xml), [OWN_1, OWN_2]);
  });

  it('reads no RSS alternate page or item link that carries a playlist as the episode\'s video', () => {
    const own = (n: number) => contentLink(`https://youtu.be/${n === 1 ? OWN_1 : OWN_2}`);
    const withAlternates = item(1, alternate(playlistPage(1)) + own(1)) + item(2, alternate(playlistPage(2)) + own(2));
    assert.deepEqual(firstPicks(rss(withAlternates)), [OWN_1, OWN_2]);
    const withLinks =
      item(1, `<link>https://youtu.be/${PLAYLIST_START}?list=PLshow</link>` + own(1)) +
      item(2, `<link>${playlistPage(2)}</link>` + own(2));
    assert.deepEqual(firstPicks(rss(withLinks)), [OWN_1, OWN_2]);
    // A single entry too: the rule reads the link alone, never the rest of the feed.
    assert.deepEqual(firstPicks(rss(item(1, alternate(playlistPage(1)) + own(1)))), [OWN_1]);
    const legacy = {
      mediaType: 'audio' as const,
      alternateMediaType: 'video' as const,
      alternateMediaUrl: `https://www.youtube.com/watch?v=${PLAYLIST_START}&list=PLshow`,
    };
    assert.deepEqual(findEpisodeVideoSources(legacy), [], 'a 1.0.3 stored alternate as well');
  });

  it('opens X when an alternate page and an identical content link both declare it (r7 F2)', () => {
    const x = `https://www.youtube.com/watch?v=${OWN_1}`;
    // Another item's link to X no longer takes it away.
    const shared = item(1, alternate(x) + contentLink(x)) + item(2, `<link>${x}</link>`);
    assert.deepEqual(firstPicks(rss(shared)), [OWN_1, OWN_1]);
    // The alternate carries a playlist, so it is no episode video; the explicit content link still is.
    const inPlaylist = `https://www.youtube.com/watch?v=${OWN_1}&amp;list=PLshow`;
    assert.deepEqual(firstPicks(rss(item(1, alternate(inPlaylist) + contentLink(inPlaylist)))), [OWN_1]);
  });

  it('keeps an item link watch?v=X without a playlist as the item\'s video, above its content links', () => {
    const xml = rss(item(1, `<link>https://www.youtube.com/watch?v=${OWN_1}</link>` + contentLink(`https://youtu.be/${OWN_2}`)));
    const episode = parsePodcastFeedXml(xml, FEED_URL).episodes[0];
    assert.equal(episode.link, `https://www.youtube.com/watch?v=${OWN_1}`);
    assert.deepEqual(findEpisodeVideoSources(episode).map((s) => s.youtubeVideoId), [OWN_1, OWN_2, PREVIOUS]);
    const spotify = { mediaType: 'audio' as const, link: `https://open.spotify.com/episode/${'a'.repeat(22)}?list=x` };
    assert.equal(pickPrimaryVideoSource(spotify)?.kind, 'spotify', 'only a YouTube address names a playlist');
  });

  it('never reads a playlist or live-stream embed as a video', () => {
    for (const host of ['www.youtube.com', 'youtube.com', 'www.youtube-nocookie.com', 'youtube-nocookie.com']) {
      assert.equal(extractYoutubeVideoId(`https://${host}/embed/videoseries?list=PLshow`), null, host);
      assert.equal(extractYoutubeVideoId(`https://${host}/embed/live_stream?channel=UCshow`), null, host);
    }
    const notes = `<p><iframe src="https://www.youtube-nocookie.com/embed/videoseries?list=PLshow"></iframe></p>
<p>Watch this episode: <a href="https://www.youtube.com/watch?v=${OWN_1}">YouTube</a></p>`;
    const episode = { mediaType: 'audio' as const, descriptionHtml: notes };
    assert.equal(pickPrimaryVideoSource(episode)?.youtubeVideoId, OWN_1);
  });
});

describe('Watch Video round 8: feed URLs are read with their character references decoded (Astra F1)', () => {
  const PLAYLIST_START = 'playStart01';
  const OWN_1 = 'ownVideo001';
  const OWN_2 = 'ownVideo002';
  const FEED_URL = 'https://feeds.example.com/show.xml';
  /** How WordPress and other feeds escape the `&` before `list=`, once more than XML needs. */
  const ESCAPED_AMPERSANDS = ['&#038;', '&#38;', '&#x26;', '&amp;amp;'];
  const rss = (items: string) => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Show</title>${items}</channel></rss>`;
  const item = (n: number, tags: string, own: string) => `
    <item>
      <guid>wp-${n}</guid><title>Episode ${n}</title>${tags}
      <enclosure url="https://cdn.example.com/w${n}.mp3" type="audio/mpeg" length="1" />
      <podcast:contentLink href="https://youtu.be/${own}">Watch</podcast:contentLink>
    </item>`;
  const firstPicks = (xml: string) =>
    parsePodcastFeedXml(xml, FEED_URL).episodes.map((episode) => pickPrimaryVideoSource(episode)?.youtubeVideoId);

  it('opens each item\'s own content link when the shared playlist link escapes its ampersand', () => {
    for (const amp of ESCAPED_AMPERSANDS) {
      const playlist = `https://www.youtube.com/watch?v=${PLAYLIST_START}${amp}list=PLshow`;
      const alternate = `<podcast:alternateEnclosure type="video/mp4"><podcast:source uri="${playlist}" /></podcast:alternateEnclosure>`;
      assert.deepEqual(firstPicks(rss(item(1, alternate, OWN_1) + item(2, alternate, OWN_2))), [OWN_1, OWN_2], amp);
      const link = `<link>${playlist}</link>`;
      assert.deepEqual(firstPicks(rss(item(1, link, OWN_1) + item(2, link, OWN_2))), [OWN_1, OWN_2], amp);
    }
  });

  it('stores the decoded address for the enclosure and the links, decoding once (a literal %26 stays)', () => {
    const xml = rss(`
    <item>
      <title>Undated</title>
      <link>https://show.example.com/ep?id=1&#038;ref=rss</link>
      <enclosure url="https://cdn.example.com/ep.mp3?a=1&#038;b=%26c&amp;amp;d=2" type="audio/mpeg" length="1" />
      <podcast:contentLink href="https://youtu.be/${OWN_1}?t=5&#x26;si=x">Watch</podcast:contentLink>
      <psc:chapters xmlns:psc="http://podlove.org/simple-chapters">
        <psc:chapter start="00:00:00" title="Intro" href="https://show.example.com/c?a=1&#038;b=2" image="https://show.example.com/i.jpg?w=1&#038;h=1" />
        <psc:chapter start="00:01:00" title="Main" />
      </psc:chapters>
    </item>`);
    const episode = parsePodcastFeedXml(xml, FEED_URL).episodes[0];
    assert.equal(episode.mediaUrl, 'https://cdn.example.com/ep.mp3?a=1&b=%26c&d=2');
    assert.equal(episode.link, 'https://show.example.com/ep?id=1&ref=rss');
    assert.deepEqual(episode.contentLinks, [{ href: `https://youtu.be/${OWN_1}?t=5&si=x`, label: 'Watch' }]);
    assert.deepEqual(
      [episode.chapters[0]?.href, episode.chapters[0]?.imageUrl],
      ['https://show.example.com/c?a=1&b=2', 'https://show.example.com/i.jpg?w=1&h=1']
    );
    // The made-up GUID still reads the link as written, so a stored episode keeps its identity.
    assert.equal(episode.guid, 'https://show.example.com/ep?id=1&#038;ref=rss');
  });

  it('decodes the show\'s own addresses the same way: its site, funding page and new feed', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>
  <title>Show</title><link>https://show.example.com/?p=1&#038;lang=en</link>
  <podcast:funding url="https://show.example.com/give?a=1&#38;b=2">Support</podcast:funding>
  <itunes:new-feed-url>https://feeds.example.com/new.xml?a=1&#x26;b=2</itunes:new-feed-url>
</channel></rss>`;
    const parsed = parsePodcastFeedXml(xml, FEED_URL);
    assert.equal(parsed.podcast.link, 'https://show.example.com/?p=1&lang=en');
    assert.equal(parsed.podcast.fundingUrl, 'https://show.example.com/give?a=1&b=2');
    assert.ok(parsed.newFeedUrl?.endsWith('new.xml?a=1&b=2'), parsed.newFeedUrl);
    const atom = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom</title><link href="https://show.example.com/?p=1&#038;lang=en" /></feed>`;
    assert.equal(parsePodcastFeedXml(atom, FEED_URL).podcast.link, 'https://show.example.com/?p=1&lang=en');
  });
});

describe('Watch Video: a show-notes video other episodes of the feed name is no episode\'s', () => {
  const promo = `<p>Our music video: <a href="https://www.youtube.com/watch?v=${YT_ID}">Bishop Gunn</a></p>`;
  const ep = (id: string, notes: string, extra: object = {}) => ({ id, mediaType: 'audio' as const, descriptionHtml: notes, ...extra });
  const ids = (sources: { youtubeVideoId?: string }[]) => sources.map((source) => source.youtubeVideoId);

  it('drops a music video every episode links (This Past Weekend), keeps one only this episode names', () => {
    const own = ep('a', `${promo} Clip: https://youtu.be/${YT_ID_2}`);
    const shared = showNotesVideosSharedInFeed(own, [ep('b', promo), ep('c', 'No links.')]);
    assert.deepEqual([...shared], [`yt:${YT_ID}`]);
    assert.deepEqual(ids(findEpisodeVideoSources(own, { sharedNotesSources: shared })), [YT_ID_2]);
    assert.equal(showNotesVideosSharedInFeed(own, [ep('c', 'No links.')]).size, 0, 'one episode alone shares nothing');
  });

  it('counts only a sibling whose notes link the video, not one that merely holds its id', () => {
    const own = ep('a', promo);
    const lookalike = ep('b', `Read more: https://example.com/articles/${YT_ID}`);
    assert.equal(showNotesVideosSharedInFeed(own, [lookalike]).size, 0);
  });

  it('a declared link stands, though other episodes\' notes name the same video', () => {
    const own = ep('a', promo, { contentLinks: [{ href: `https://youtu.be/${YT_ID}`, label: 'Watch' }] });
    const shared = showNotesVideosSharedInFeed(own, [ep('b', promo)]);
    assert.deepEqual(ids(findEpisodeVideoSources(own, { sharedNotesSources: shared })), [YT_ID]);
  });
});

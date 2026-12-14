import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parsePodcastFeedXml } from '../parser/feedParser';
import {
  buildExternalVideoUrl,
  extractSpotifyEpisodeId,
  extractVideoLinksFromShowNotes,
  extractYoutubeVideoId,
  findEpisodeVideoSources,
  pickPrimaryVideoSource,
} from '../playback/videoSources';
import {
  applyVideoNudgeOffset,
  formatVideoOffsetLabel,
  mapAudioToVideoSec,
  matchLocalChaptersToYoutube,
  validateVideoChapterOffsets,
} from '../playback/videoTimeMap';
import {
  canRequestVideoAlignment,
  fetchVideoAlignment,
  parseStoredShowVideoOffsets,
  parseStoredVideoAlignCache,
  pruneVideoAlignCache,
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
  it('maps audio time using chapter offsets when present, else show offset, minus 3s lead', () => {
    const offsets = [
      { audioStartSec: 0, videoStartSec: 0 },
      { audioStartSec: 345, videoStartSec: 300 },
      { audioStartSec: 1260, videoStartSec: 1200 },
    ];
    // Inside chapter 2 (audio 400s -> delta -45s -> 355s - 3s lead = 352s)
    assert.equal(
      mapAudioToVideoSec({ audioPositionSec: 400, chapterOffsets: offsets, showOffsetSec: 999 }),
      352
    );
    // Inside chapter 3 (audio 1300s -> delta -60s -> 1240s - 3s lead = 1237s)
    assert.equal(mapAudioToVideoSec({ audioPositionSec: 1300, chapterOffsets: offsets }), 1237);
    // Fallback without chapters: show offset -30s, minus 3s lead
    assert.equal(mapAudioToVideoSec({ audioPositionSec: 200, showOffsetSec: -30 }), 167);
    // Clamped at 0
    assert.equal(mapAudioToVideoSec({ audioPositionSec: 2, showOffsetSec: 0 }), 0);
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
    const ok = await fetchVideoAlignment({
      episodeKey: key,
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
    const huge: Record<string, { available: boolean; offsets: []; youtubeChapters: []; cachedAt: number }> = {};
    for (let i = 0; i < 250; i += 1) {
      huge[`k${i}`] = { available: false, offsets: [], youtubeChapters: [], cachedAt: i };
    }
    const pruned = pruneVideoAlignCache(huge);
    assert.equal(Object.keys(pruned).length, 200);
    assert.ok(pruned.k249);
    assert.equal(pruned.k0, undefined);
    assert.deepEqual(parseStoredVideoAlignCache('bad'), {});
  });
});

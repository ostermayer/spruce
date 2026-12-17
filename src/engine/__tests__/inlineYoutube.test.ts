import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildYoutubeEmbedHtml,
  createInlineVideoSession,
  currentInlineTransport,
  INLINE_LOAD_TIMEOUT_MS,
  INLINE_PLAYER_ORIGIN,
  inlinePlayerCommand,
  InlineVideoDeps,
  InlineVideoTarget,
  parseInlinePlayerMessage,
  YT_STATE,
} from '../playback/inlineYoutube';
import {
  defaultPlayerTab,
  hudPlacement,
  keepPlayerTab,
  knownVideoKind,
  playerTabsFor,
  videoSourceLabel,
  videoTabStage,
  watchVideoAccessibilityLabel,
} from '../playback/playerTabs';
import { WatchVideoPlan } from '../playback/videoLookup';
import { youtubeVideoSource } from '../playback/videoSources';
import { mapAudioToVideoSec, mapVideoToAudioSec } from '../playback/videoTimeMap';

const YT_ID = 'dQw4w9WgXcQ';
const NONCE = 'abc123def456ghi789jk';
const youtube = youtubeVideoSource(YT_ID)!;
const offsets = [
  { audioStartSec: 0, videoStartSec: 0 },
  { audioStartSec: 600, videoStartSec: 540 },
  { audioStartSec: 1800, videoStartSec: 1650 },
];

describe('Inline video: time maps both ways', () => {
  it('maps a video second back to the podcast through the chapter it is in', () => {
    assert.equal(mapVideoToAudioSec({ videoPositionSec: 300, chapterOffsets: offsets }), 300);
    assert.equal(mapVideoToAudioSec({ videoPositionSec: 840, chapterOffsets: offsets }), 900);
    assert.equal(mapVideoToAudioSec({ videoPositionSec: 2000, chapterOffsets: offsets }), 2150);
    assert.equal(mapVideoToAudioSec({ videoPositionSec: 100, nudgeSec: 30 }), 70, 'the nudge comes off');
    assert.equal(mapVideoToAudioSec({ videoPositionSec: 10, nudgeSec: 30 }), 0, 'never before the start');
  });

  it('returns to the same podcast second it left, without the opening lead', () => {
    for (const audio of [0, 120, 500, 600, 900, 1500, 1800, 3000]) {
      const video = mapAudioToVideoSec({ audioPositionSec: audio, chapterOffsets: offsets, leadSec: 0 });
      assert.equal(mapVideoToAudioSec({ videoPositionSec: video, chapterOffsets: offsets }), audio, `audio ${audio}`);
    }
    const opened = mapAudioToVideoSec({ audioPositionSec: 900, chapterOffsets: offsets });
    assert.equal(mapVideoToAudioSec({ videoPositionSec: opened, chapterOffsets: offsets }), 897, 'the 3 s lead replays');
    // Audio 599 is in the minute the audio has before its second chapter and the video lacks (an
    // ad): forward it lands on video 599, which the video's own chapters place 59 s into chapter 2.
    assert.equal(mapVideoToAudioSec({ videoPositionSec: 599, chapterOffsets: offsets }), 659);
  });
});

describe('Inline video: the embed page', () => {
  it('is YouTube\'s own player on youtube-nocookie.com, inline, from the mapped second', () => {
    const html = buildYoutubeEmbedHtml({ videoId: YT_ID, startSec: 897.6, nonce: NONCE });
    assert.match(html, /"host":"https:\/\/www\.youtube-nocookie\.com"/);
    assert.match(html, /https:\/\/www\.youtube\.com\/iframe_api/);
    assert.match(html, /"playsinline":1/);
    assert.match(html, /"start":897[,}]/);
    assert.match(html, new RegExp(`"origin":"${INLINE_PLAYER_ORIGIN.replace(/\./g, '\\.')}"`));
    assert.doesNotMatch(html, /"controls":0|mute|modestbranding/, 'controls, sound and branding stay YouTube\'s');
    assert.equal((html.match(/<div /g) ?? []).length, 1, 'nothing over the player');
    assert.throws(() => buildYoutubeEmbedHtml({ videoId: '"><script>', startSec: 0, nonce: NONCE }));
    assert.throws(() => buildYoutubeEmbedHtml({ videoId: YT_ID, startSec: 0, nonce: '"; alert(1); "' }));
    assert.doesNotMatch(html, /"autoplay"/, 'Spruce plays it once it is on screen');
  });

  it('reads only well-formed messages and sends only known commands', () => {
    const signed = (body: string) => body.replace(/^\{/, `{"n":"${NONCE}",`);
    assert.deepEqual(parseInlinePlayerMessage(signed('{"type":"state","time":12.5,"state":1}'), NONCE), { type: 'state', time: 12.5, state: 1, vid: '' });
    assert.deepEqual(parseInlinePlayerMessage(signed('{"type":"error","code":150}'), NONCE), { type: 'error', code: 150 });
    assert.deepEqual(parseInlinePlayerMessage(signed('{"type":"ready"}'), NONCE), { type: 'ready' });
    for (const bad of ['', 'nope', '{"type":"time"}', '{"type":"state","time":"x","state":1}', 42, 'x'.repeat(600)]) {
      assert.equal(parseInlinePlayerMessage(typeof bad === 'string' ? signed(bad) : bad, NONCE), null, String(bad).slice(0, 20));
    }
    assert.equal(parseInlinePlayerMessage('{"type":"ready"}', NONCE), null, 'no nonce: another frame');
    assert.equal(inlinePlayerCommand('seek', 61.5), 'window.spruceCommand && window.spruceCommand("seek", 61.5); true;');
    assert.equal(inlinePlayerCommand('pause'), 'window.spruceCommand && window.spruceCommand("pause", 0); true;');
  });
});

/** A fake player screen: the podcast, the embed bridge and every call the session makes. */
function harness() {
  const clock = { now: 1_000_000 };
  const calls = {
    paused: 0,
    returned: [] as { episodeId: string; audioSec: number; play: boolean }[],
    shown: [] as number[],
    external: [] as InlineVideoTarget[],
    hud: [] as string[],
    bridge: [] as string[],
  };
  const timers: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  const deps: InlineVideoDeps = {
    pauseAudio: () => {
      calls.paused += 1;
    },
    returnToAudio: async (episodeId, audioSec, play) => {
      calls.returned.push({ episodeId, audioSec, play });
    },
    showAudioPosition: (_episodeId, audioSec) => calls.shown.push(audioSec),
    openExternally: async (target) => {
      calls.external.push(target);
    },
    showHud: (message) => calls.hud.push(message),
    now: () => clock.now,
    schedule: (fn, ms) => {
      const timer = { fn, ms, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    onChange: () => {},
  };
  const session = createInlineVideoSession(deps);
  session.attach({
    play: () => calls.bridge.push('play'),
    pause: () => calls.bridge.push('pause'),
    seekTo: (sec) => calls.bridge.push(`seek ${sec}`),
  });
  const target: InlineVideoTarget = {
    episodeId: 'A',
    podcastId: 'pod',
    source: youtube,
    timing: { chapterOffsets: offsets, nudgeSec: 0, savesShowOffset: false },
    audioPositionSec: 900,
  };
  return { clock, calls, timers, session, target };
}

describe('Inline video: audio -> video -> audio', () => {
  it('pauses the podcast, plays the video from the mapped second, and keeps the timer on the video', () => {
    const h = harness();
    assert.equal(h.session.start(h.target), true);
    assert.equal(h.calls.paused, 1);
    assert.equal(h.session.snapshot().phase, 'loading');
    assert.equal(h.session.snapshot().startVideoSec, 837, 'audio 900 -> video 840, 3 s early');
    assert.ok(currentInlineTransport(), 'the player\'s controls drive the video');
    h.session.handle({ type: 'state', time: 837, state: YT_STATE.PLAYING, vid: YT_ID });
    h.session.handle({ type: 'time', time: 960, state: YT_STATE.PLAYING, vid: YT_ID });
    assert.deepEqual(h.calls.shown, [897, 1020]);
    assert.equal(h.session.snapshot().phase, 'playing');
    assert.deepEqual(h.calls.hud, ['Switched to Video']);
  });

  it('Audio Only returns the podcast to the video\'s mapped time and plays it', async () => {
    const h = harness();
    h.session.start(h.target);
    h.session.handle({ type: 'state', time: 837, state: YT_STATE.PLAYING, vid: YT_ID }); // the main video at its start
    h.session.handle({ type: 'time', time: 960, state: YT_STATE.PLAYING, vid: YT_ID });
    h.clock.now += 4_000;
    await h.session.backToAudio('user');
    assert.deepEqual(h.calls.returned, [{ episodeId: 'A', audioSec: 1024, play: true }], 'the video played 4 s past its last report');
    assert.deepEqual(h.calls.bridge, ['pause']);
    assert.equal(h.calls.hud.at(-1), 'Switched to Audio Only');
    assert.equal(currentInlineTransport(), null);
    assert.equal(h.session.snapshot().phase, 'idle');
  });

  it('leaving the player or locking the phone hands back to the podcast; it plays on only if the video did', async () => {
    for (const reason of ['background', 'leave'] as const) {
      const playing = harness();
      playing.session.start(playing.target);
      playing.session.handle({ type: 'state', time: 837, state: YT_STATE.PLAYING, vid: YT_ID });
      playing.session.handle({ type: 'time', time: 960, state: YT_STATE.PLAYING, vid: YT_ID });
      await playing.session.backToAudio(reason);
      assert.deepEqual(playing.calls.returned, [{ episodeId: 'A', audioSec: 1020, play: true }], reason);

      const paused = harness();
      paused.session.start(paused.target);
      paused.session.handle({ type: 'state', time: 837, state: YT_STATE.PLAYING, vid: YT_ID });
      paused.session.handle({ type: 'state', time: 960, state: YT_STATE.PAUSED, vid: YT_ID });
      paused.clock.now += 60_000;
      await paused.session.backToAudio(reason);
      assert.deepEqual(paused.calls.returned, [{ episodeId: 'A', audioSec: 1020, play: false }], `${reason}, paused`);
    }
  });

  it('the podcast resumed from elsewhere (lock screen, CarPlay) takes over at the video\'s time', async () => {
    const h = harness();
    h.session.start(h.target);
    h.session.handle({ type: 'state', time: 837, state: YT_STATE.PLAYING, vid: YT_ID }); // the main video at its start
    h.session.handle({ type: 'state', time: 960, state: YT_STATE.PAUSED, vid: YT_ID });
    await h.session.backToAudio('audio_resumed');
    assert.deepEqual(h.calls.returned, [{ episodeId: 'A', audioSec: 1020, play: true }]);
  });

  it('following YouTube\'s own link out returns the podcast to the video\'s time, paused', async () => {
    const h = harness();
    h.session.start(h.target);
    h.session.handle({ type: 'state', time: 837, state: YT_STATE.PLAYING, vid: YT_ID }); // the main video at its start
    h.session.handle({ type: 'time', time: 960, state: YT_STATE.PLAYING, vid: YT_ID });
    await h.session.backToAudio('handoff');
    assert.deepEqual(h.calls.returned, [{ episodeId: 'A', audioSec: 1020, play: false }]);
  });

  it('another episode taking the player stops the video and leaves the podcast alone', () => {
    const h = harness();
    h.session.start(h.target);
    h.session.abandon();
    assert.deepEqual([h.calls.returned, h.calls.bridge], [[], ['pause']]);
    assert.equal(currentInlineTransport(), null);
  });

  it('the video\'s end returns to the podcast there, which plays on (completion follows its own rules)', () => {
    const h = harness();
    h.session.start(h.target);
    h.session.handle({ type: 'state', time: 837, state: YT_STATE.PLAYING, vid: YT_ID }); // the main video at its start
    h.session.handle({ type: 'state', time: 2400, state: YT_STATE.ENDED, vid: YT_ID });
    assert.deepEqual(h.calls.returned, [{ episodeId: 'A', audioSec: 2550, play: true }]);
  });

  it('the player\'s own controls play, pause and seek the video on its timeline', () => {
    const h = harness();
    h.session.start(h.target);
    const transport = currentInlineTransport()!;
    assert.equal(transport.isPlaying(), false, 'the player shows Play until the video reports');
    h.session.handle({ type: 'ready' });
    h.session.handle({ type: 'state', time: 840, state: YT_STATE.PLAYING, vid: YT_ID });
    assert.equal(transport.isPlaying(), true, 'and Pause while it plays');
    transport.togglePlay();
    transport.seekToAudioMs(1_900_000);
    transport.pause();
    assert.deepEqual(h.calls.bridge, ['play', 'pause', 'seek 1750', 'pause']);
  });
});

describe('Inline video: fallbacks', () => {
  for (const code of [101, 150, 153, 2, 5, 100]) {
    it(`an embed error ${code} opens the video in YouTube at its time, as before`, async () => {
      const h = harness();
      h.session.start(h.target);
      h.session.handle({ type: 'error', code });
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(h.calls.external, [h.target]);
      assert.deepEqual(h.calls.returned, [{ episodeId: 'A', audioSec: 900, play: false }], 'the podcast waits there, paused');
      assert.equal(currentInlineTransport(), null);
    });
  }

  it('a page that fails, or never reports, opens YouTube too', async () => {
    const failed = harness();
    failed.session.start(failed.target);
    await failed.session.pageFailed();
    assert.equal(failed.calls.external.length, 1);

    const silent = harness();
    silent.session.start(silent.target);
    assert.equal(silent.timers[0].ms, INLINE_LOAD_TIMEOUT_MS);
    silent.timers[0].fn();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(silent.calls.external.length, 1);

    const playing = harness();
    playing.session.start(playing.target);
    playing.session.handle({ type: 'state', time: 837, state: YT_STATE.PLAYING, vid: YT_ID });
    assert.equal(playing.timers[0].cancelled, true, 'a video that plays has loaded');
  });

  it('starts nothing without a YouTube video, and a new start ends the old one', () => {
    const h = harness();
    assert.equal(h.session.start({ ...h.target, source: { kind: 'spotify', url: 'https://open.spotify.com/episode/x' } }), false);
    assert.equal(h.calls.paused, 0);
    h.session.start(h.target);
    h.session.start({ ...h.target, episodeId: 'B' });
    assert.equal(h.session.snapshot().episodeId, 'B');
    assert.deepEqual(h.calls.returned, [], 'the old one hands nothing back');
  });

  it('ignores messages once it ended', async () => {
    const h = harness();
    h.session.start(h.target);
    await h.session.backToAudio('user');
    h.session.handle({ type: 'error', code: 150 });
    h.session.handle({ type: 'time', time: 10, state: YT_STATE.PLAYING, vid: YT_ID });
    assert.deepEqual([h.calls.external.length, h.calls.shown.length], [0, 0]);
  });
});

describe('Player tabs: no Artwork tab, a Video tab only for a known video (Dan, 2026-12-16)', () => {
  const none: WatchVideoPlan = { kind: 'none' };
  it('names a video the feed plays or the plan names on YouTube; Spotify is none', () => {
    assert.equal(knownVideoKind({ isVideo: false, hasFeedVideo: true, plan: none, inlineActive: false }), 'feed');
    assert.equal(knownVideoKind({ isVideo: true, hasFeedVideo: false, plan: none, inlineActive: false }), 'feed');
    assert.equal(knownVideoKind({ isVideo: false, hasFeedVideo: false, plan: { kind: 'youtube', source: youtube }, inlineActive: false }), 'youtube');
    assert.equal(knownVideoKind({ isVideo: false, hasFeedVideo: false, plan: { kind: 'discover', fallback: youtube }, inlineActive: false }), 'youtube');
    const spotify = { kind: 'spotify' as const, url: 'https://open.spotify.com/episode/x' };
    assert.equal(knownVideoKind({ isVideo: false, hasFeedVideo: false, plan: { kind: 'open', source: spotify }, inlineActive: false }), null);
    assert.equal(knownVideoKind({ isVideo: false, hasFeedVideo: false, plan: none, inlineActive: false }), null);
  });

  it('shows Video where Artwork was, only with a video, and opens on the most useful tab without switching after open', () => {
    assert.deepEqual(playerTabsFor(true), ['notes', 'video', 'chapters', 'queue', 'marks']);
    assert.deepEqual(playerTabsFor(false), ['notes', 'chapters', 'queue', 'marks']);
    assert.equal(defaultPlayerTab({ hasVideo: true, hasNotes: true, hasChapters: true }), 'video');
    assert.equal(defaultPlayerTab({ hasVideo: false, hasNotes: true, hasChapters: true }), 'notes');
    assert.equal(defaultPlayerTab({ hasVideo: false, hasNotes: false, hasChapters: true }), 'chapters');
    assert.equal(defaultPlayerTab({ hasVideo: false, hasNotes: false, hasChapters: false }), 'queue');
    assert.equal(keepPlayerTab('marks', { hasVideo: false, hasNotes: true, hasChapters: false }), 'marks');
    assert.equal(keepPlayerTab('video', { hasVideo: false, hasNotes: true, hasChapters: false }), 'notes', 'a video gone');
    // Frozen default chosen once at open stays on Notes even after a late lookup adds Video.
    assert.equal(keepPlayerTab('notes', { hasVideo: true, hasNotes: true, hasChapters: true }), 'notes');
    const player = fs.readFileSync(path.resolve(__dirname, '../../../src/app/player.tsx'), 'utf8');
    assert.match(
      player,
      /prev\.episodeId === episodeId && prev\.frozenDefault\s*\?\s*prev\s*:\s*\{\s*episodeId,\s*tab: prev\.episodeId === episodeId \? prev\.tab : null,\s*frozenDefault: defaultPlayerTab\(tabFactsRef\.current\),\s*\}/
    );
    assert.doesNotMatch(player, /playerTabAfterLookup/);
  });

  it('shows the poster until a video plays, then that video; reads its play control aloud', () => {
    assert.equal(videoTabStage({ isVideo: false, inlineVideoEpisodeId: null, episodeId: 'A' }), 'poster');
    assert.equal(videoTabStage({ isVideo: true, inlineVideoEpisodeId: null, episodeId: 'A' }), 'feed_video');
    assert.equal(videoTabStage({ isVideo: false, inlineVideoEpisodeId: 'A', episodeId: 'A' }), 'youtube_inline');
    assert.equal(videoTabStage({ isVideo: false, inlineVideoEpisodeId: 'B', episodeId: 'A' }), 'poster', 'another episode\'s video');
    assert.equal(watchVideoAccessibilityLabel(754), 'Watch video at 12:34');
    assert.equal(watchVideoAccessibilityLabel(3725), 'Watch video at 1:02:05');
    assert.equal(videoSourceLabel('youtube'), 'YouTube');
    assert.equal(videoSourceLabel('feed'), null);
  });
});

describe('Inline video: nothing covers YouTube\'s player (its embed terms)', () => {
  const root = path.resolve(__dirname, '../../..');
  const playerSrc = fs.readFileSync(path.join(root, 'src/app/player.tsx'), 'utf8');
  const stageSrc = fs.readFileSync(path.join(root, 'src/components/InlineYoutubeStage.tsx'), 'utf8');

  it('puts the player\'s toasts below the video while YouTube plays inline, over the stage otherwise', () => {
    assert.equal(hudPlacement({ viewTab: 'video', videoStage: 'youtube_inline' }), 'below_video');
    assert.equal(hudPlacement({ viewTab: 'video', videoStage: 'poster' }), 'over_stage', 'the poster is no player');
    assert.equal(hudPlacement({ viewTab: 'video', videoStage: 'feed_video' }), 'over_stage', 'the feed\'s own video');
    assert.equal(hudPlacement({ viewTab: 'notes', videoStage: 'youtube_inline' }), 'over_stage');
  });

  it('the player draws its toast and the Smart Skip pill over the stage only when no YouTube player is there', () => {
    assert.match(playerSrc, /\{hudMessage && hudSpot === 'over_stage' \? \(\s*<View pointerEvents="none" style=\{styles\.hudCenterOverlay\}>/);
    assert.match(playerSrc, /notice=\{hudSpot === 'below_video' \? hudMessage : null\}/);
    assert.match(playerSrc, /\{hudSpot === 'below_video' \? null : effectiveRules\.smartSkipMode === 'manual' &&/);
  });

  it('the inline stage keeps only YouTube\'s player inside the video frame, the toast in a row below it', () => {
    assert.match(stageSrc, /<View style=\{\[styles\.wrap, [^\n]*\]\}>\s*<EmbedWebView[^>]*?[\s\S]*?\/>\s*<\/View>/);
    const frameEnd = stageSrc.indexOf('</View>', stageSrc.indexOf('<EmbedWebView'));
    assert.ok(stageSrc.indexOf('styles.noticeRow') > frameEnd, 'the toast row comes after the video frame closes');
    assert.match(stageSrc, /AccessibilityInfo\.announceForAccessibility\(notice\)/);
  });
});

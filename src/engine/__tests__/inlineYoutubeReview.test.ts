/**
 * Reviews of feat/inline-youtube: f866ea1 (agy swarm) and a52d38d (round 2, five models). The
 * inline player's trusted position, its one visibility gate, its navigation and messages, the
 * one transport while it plays, and YouTube's terms.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  createInlineVideoSession,
  currentInlineTransport,
  handBackInlineVideo,
  INLINE_LOAD_TIMEOUT_MS,
  INLINE_PLAYER_ORIGIN,
  inlineNavigation,
  InlineVideoDeps,
  InlineVideoTarget,
  leaveInlineVideo,
  parseInlinePlayerMessage,
  UNCOVER_SETTLE_MS,
  YT_STATE,
} from '../playback/inlineYoutube';
import { buildYoutubeEmbedHtml } from '../playback/inlineYoutubePage';
import { clearInlineCovers, coverInlinePlayer, inlineCoverCount, subscribeInlineCovers } from '../playback/inlineCovers';
import { identifierCarriesToken } from '../utils/mediaAccess';
import { inlineVisibility, knownVideoKind, posterFrameSize, videoFrameSize } from '../playback/playerTabs';
import { youtubeVideoSource } from '../playback/videoSources';
import { mapAudioToVideoSec, mapVideoToAudioSec } from '../playback/videoTimeMap';
import {
  isCurrentYoutubeAgreement,
  YOUTUBE_NOTICE_AGREE,
  YOUTUBE_NOTICE_VERSION,
  YOUTUBE_TERMS_LINKS,
} from '../playback/youtubeTerms';

const YT_ID = 'dQw4w9WgXcQ';
const AD_ID = 'abc123XYZ_-';
const NONCE = 'abc123def456ghi789jk';
const offsets = [
  { audioStartSec: 0, videoStartSec: 0 },
  { audioStartSec: 600, videoStartSec: 540 },
  { audioStartSec: 1800, videoStartSec: 1650 },
];
const ROOT = path.resolve(__dirname, '../../..');
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const flush = () => new Promise((resolve) => setImmediate(resolve));

function harness() {
  const clock = { now: 1_000_000 };
  const calls = {
    returned: [] as { audioSec: number; play: boolean }[],
    shown: [] as number[],
    external: [] as InlineVideoTarget[],
    bridge: [] as string[],
  };
  const timers: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  const deps: InlineVideoDeps = {
    pauseAudio: () => {},
    returnToAudio: async (_episodeId, audioSec, play) => {
      calls.returned.push({ audioSec, play });
    },
    showAudioPosition: (_episodeId, audioSec) => calls.shown.push(audioSec),
    openExternally: async (target) => {
      calls.external.push(target);
    },
    showHud: () => {},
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
    source: youtubeVideoSource(YT_ID)!,
    timing: { chapterOffsets: offsets, nudgeSec: 0, savesShowOffset: false },
    audioPositionSec: 900,
  };
  // Audio 900 opens video 837 (840, 3 s early).
  const report = (time: number, state: number, vid: string = YT_ID) => session.handle({ type: 'time', time, state, vid });
  const ready = () => session.handle({ type: 'ready' });
  const liveTimers = () => timers.filter((timer) => !timer.cancelled);
  return { clock, calls, timers, liveTimers, session, target, report, ready };
}

describe('Round 2, position trust: only the main video\'s own reports move the podcast', () => {
  it('a loading player reports 0: the podcast keeps its place', async () => {
    const h = harness();
    h.session.start(h.target);
    for (const state of [YT_STATE.UNSTARTED, YT_STATE.BUFFERING, YT_STATE.CUED]) h.report(0, state, '');
    assert.deepEqual(h.calls.shown, []);
    await h.session.backToAudio('user');
    assert.deepEqual(h.calls.returned, [{ audioSec: 900, play: true }], 'back where it was, not 0:00');
  });

  it('an ad, named or not, never moves, starts or ends anything (Carbon F4, Astra F9)', async () => {
    const h = harness();
    h.session.start(h.target);
    h.report(5, YT_STATE.PLAYING, AD_ID);
    h.report(3, YT_STATE.PLAYING, '');
    h.report(15, YT_STATE.ENDED, '');
    h.report(15, YT_STATE.ENDED, AD_ID);
    assert.deepEqual(h.calls.shown, []);
    assert.equal(h.session.snapshot().episodeId, 'A', 'an ad ending ends nothing');
    h.report(837, YT_STATE.PLAYING);
    h.report(900, YT_STATE.PLAYING);
    h.report(5, YT_STATE.PLAYING, '');
    h.report(10, YT_STATE.ENDED, '');
    assert.deepEqual(h.calls.shown, [897, 960]);
    assert.equal(h.session.snapshot().episodeId, 'A');
    await h.session.backToAudio('user');
    assert.equal(h.calls.returned[0].audioSec, 960, 'never rewound to the ad\'s seconds');
  });

  it('a mid-roll ad stops the main video\'s clock (Astra F8, Neon F4)', async () => {
    const h = harness();
    h.session.start(h.target);
    h.report(900, YT_STATE.PLAYING);
    h.clock.now += 2_000;
    h.report(1, YT_STATE.PLAYING, AD_ID);
    h.clock.now += 60_000;
    await h.session.backToAudio('user');
    assert.equal(h.calls.returned[0].audioSec, 962, 'the 2 s before the ad, not the 60 s of it');
  });

  it('the main video counts wherever it plays: clamped, or scrubbed in YouTube (Neon F5, Carbon F5)', () => {
    const h = harness();
    h.session.start(h.target);
    h.report(2400, YT_STATE.PLAYING);
    assert.deepEqual(h.calls.shown, [2550]);
  });

  it('a seek before the player is ready waits for it, and a handback keeps it (Astra F10, DeepSeek F2)', async () => {
    const html = buildYoutubeEmbedHtml({ videoId: YT_ID, startSec: 600, nonce: NONCE });
    assert.match(html, /if \(name === 'seek' && !ready\) \{ pendingSeek = arg; return; \}/);
    assert.match(html, /if \(pendingSeek !== null\) \{ player\.seekTo\(pendingSeek, true\); pendingSeek = null; \}/);
    const h = harness();
    h.session.start(h.target);
    currentInlineTransport()!.seekToAudioMs(300_000);
    await h.session.backToAudio('user');
    assert.equal(h.calls.returned[0].audioSec, 300, 'the listener\'s seek, not the start');
    const later = harness();
    later.session.start(later.target);
    currentInlineTransport()!.seekToAudioMs(300_000);
    later.report(300, YT_STATE.PLAYING);
    later.report(1000, YT_STATE.PLAYING);
    assert.equal(later.calls.shown.at(-1), 1060, 'reports from the sought place count');
  });

  it('the main video\'s end always hands back, also before it reported playing (GLM F2)', async () => {
    const h = harness();
    h.session.start(h.target);
    h.report(1700, YT_STATE.ENDED);
    await flush();
    assert.deepEqual(h.calls.returned, [{ audioSec: 1850, play: true }], 'the podcast plays on from the video\'s end');
  });

  it('a player that never plays opens YouTube after the load time; an ad or a cover keeps it waiting', async () => {
    const stuck = harness();
    stuck.session.start(stuck.target);
    stuck.ready();
    stuck.report(0, YT_STATE.UNSTARTED, '');
    stuck.report(0, YT_STATE.BUFFERING, '');
    const [timeout] = stuck.liveTimers();
    assert.equal(timeout.ms, INLINE_LOAD_TIMEOUT_MS);
    timeout.fn();
    await flush();
    assert.equal(stuck.calls.external.length, 1);

    const ad = harness();
    ad.session.start(ad.target);
    ad.report(4, YT_STATE.PLAYING, AD_ID);
    assert.equal(ad.timers.filter((timer) => timer.ms === INLINE_LOAD_TIMEOUT_MS).length, 2, 'the ad re-arms the wait');
    const rearmed = ad.liveTimers().find((timer) => timer.ms === INLINE_LOAD_TIMEOUT_MS)!;
    ad.session.setVisibility('covered');
    rearmed.fn();
    await flush();
    assert.equal(ad.calls.external.length, 0, 'never under a sheet');
  });

  it('an embed failure moves the podcast to the video\'s place before YouTube opens (Astra F11)', async () => {
    const h = harness();
    h.session.start(h.target);
    h.report(900, YT_STATE.PLAYING);
    h.clock.now += 60_000;
    h.session.handle({ type: 'error', code: 150 });
    await flush();
    assert.deepEqual(h.calls.returned, [{ audioSec: 1020, play: false }]);
    assert.equal(h.calls.external[0].audioPositionSec, 1020);
  });

  it('a stretch only the video has maps to where the next chapter starts in the audio (Astra F13)', () => {
    const insert = [
      { audioStartSec: 0, videoStartSec: 0 },
      { audioStartSec: 600, videoStartSec: 720 },
    ];
    const opened = mapAudioToVideoSec({ audioPositionSec: 600, chapterOffsets: insert });
    for (const video of [opened, 700, 719, 720]) {
      assert.equal(mapVideoToAudioSec({ videoPositionSec: video, chapterOffsets: insert }), 600, `video ${video}`);
    }
    assert.equal(mapVideoToAudioSec({ videoPositionSec: 780, chapterOffsets: insert }), 660);
  });

  it('only this page\'s messages count: another frame lacks its nonce (DeepSeek F3)', () => {
    const body = { type: 'time', time: 999999, state: 1, vid: YT_ID };
    assert.equal(parseInlinePlayerMessage(JSON.stringify(body), NONCE), null);
    assert.equal(parseInlinePlayerMessage(JSON.stringify({ ...body, n: 'zzzzzzzzzzzzzzzzzzzz' }), NONCE), null);
    assert.deepEqual(parseInlinePlayerMessage(JSON.stringify({ ...body, n: NONCE }), NONCE), { type: 'time', time: 999999, state: 1, vid: YT_ID });
    assert.deepEqual(parseInlinePlayerMessage(JSON.stringify({ ...body, vid: '<x>', n: NONCE }), NONCE), { type: 'time', time: 999999, state: 1, vid: '' });
    const html = buildYoutubeEmbedHtml({ videoId: YT_ID, startSec: 0, nonce: NONCE });
    assert.match(html, /message\.n = config\.nonce;/);
  });
});

describe('Round 2, one visibility gate: the video loads, starts or plays only while seen', () => {
  it('reads the player screen', () => {
    const base = { focused: true, appState: 'active', covered: false, fits: true };
    assert.equal(inlineVisibility(base), 'visible');
    assert.equal(inlineVisibility({ ...base, covered: true }), 'covered');
    assert.equal(inlineVisibility({ ...base, appState: 'inactive' }), 'covered', 'iOS over the app');
    assert.equal(inlineVisibility({ ...base, appState: 'background' }), 'hidden');
    assert.equal(inlineVisibility({ ...base, focused: false }), 'hidden', 'a pushed screen');
    assert.equal(inlineVisibility({ ...base, fits: false }), 'covered', 'a stage too small pauses it (final check)');
  });

  it('never starts while hidden: a pending tap starts nothing (Astra F3, Neon F2)', () => {
    const h = harness();
    h.session.setVisibility('hidden');
    assert.equal(h.session.start(h.target), false);
    assert.equal(currentInlineTransport(), null);
  });

  it('a video starting under a sheet stays paused until it closes (Neon F1/F2, Carbon F2, DeepSeek F1, Astra F4)', () => {
    const h = harness();
    h.session.setVisibility('covered');
    h.session.start(h.target);
    h.ready();
    assert.deepEqual(h.calls.bridge, [], 'ready, but covered: no play');
    h.session.setVisibility('visible');
    const settle = h.liveTimers().find((timer) => timer.ms === UNCOVER_SETTLE_MS)!;
    settle.fn();
    assert.deepEqual(h.calls.bridge, ['play']);
  });

  it('anything that plays while covered pauses at once, also a stale report', () => {
    const h = harness();
    h.session.start(h.target);
    h.ready();
    h.report(837, YT_STATE.PLAYING);
    h.session.setVisibility('covered');
    h.report(837.4, YT_STATE.PLAYING);
    h.report(5, YT_STATE.PLAYING, AD_ID);
    assert.deepEqual(h.calls.bridge, ['play', 'pause', 'pause', 'pause']);
  });

  it('a sheet that closes as another opens never lets the video play between (Carbon F2/F3)', () => {
    const h = harness();
    h.session.start(h.target);
    h.ready();
    h.report(837, YT_STATE.PLAYING);
    h.session.setVisibility('covered');
    h.report(838, YT_STATE.PAUSED);
    h.session.setVisibility('visible');
    h.session.setVisibility('covered');
    assert.equal(h.liveTimers().filter((timer) => timer.ms === UNCOVER_SETTLE_MS).length, 0);
    assert.deepEqual(h.calls.bridge, ['play', 'pause']);
  });

  it('hidden hands back, playing on only if the video was (or a cover held it)', async () => {
    const h = harness();
    h.session.start(h.target);
    h.ready();
    h.report(837, YT_STATE.PLAYING);
    h.session.setVisibility('covered');
    h.report(838, YT_STATE.PAUSED);
    h.session.setVisibility('hidden');
    await flush();
    assert.deepEqual(h.calls.returned, [{ audioSec: 898, play: true }]);
  });

  it('the player wires every cover, dialog and the share sheet to the gate (Astra F5, DeepSeek F4, Carbon F3)', () => {
    const player = read('src/app/player.tsx');
    assert.match(player, /inlineSession\.setVisibility\(inlineView\);/);
    assert.match(player, /covered: sheetOpen \|\| otherCover,/);
    assert.doesNotMatch(player, /Alert\.alert\(/, 'every dialog over the player covers it');
    assert.match(player, /whileCoveringPlayer\(\(\) =>\s*Share\.share\(/);
    const sheet = read('src/components/EpisodeActionSheet.tsx');
    assert.match(sheet, /useInlineCover\(playlistPickerEpisodeId !== null\);/);
    assert.match(sheet, /whileCoveringPlayer\(\(\) =>\s*Share\.share\(/);
  });

  it('a tap still waiting ends when the player is no longer seen; the background question waits for it (Astra F3, F20)', () => {
    const hook = read('src/components/useWatchVideoAction.ts');
    assert.match(hook, /holds: \(\) => claims\.holds\(ticket\) && screenRef\.current\.shown && AppState\.currentState !== 'background',/);
    assert.match(hook, /if \(!lookupLoaded \|\| !screenActive\) return;/);
    assert.match(hook, /\[episodeId, request\?\.episodeKey, lookupLoaded, screenActive\]/);
  });
});

describe('Round 2, layout: YouTube\'s player fits the stage, nothing of Spruce\'s over it (GLM F1, Neon F3)', () => {
  it('sizes a 16:9 frame that leaves room for the rows under it', () => {
    assert.equal(videoFrameSize({ width: 0, height: 0 }), null, 'not measured yet');
    assert.deepEqual(videoFrameSize({ width: 402, height: 440 }), { width: 378, height: 212, fits: true }, 'iPhone 17 Pro');
    assert.deepEqual(videoFrameSize({ width: 1194, height: 450 }), { width: 558, height: 313, fits: true }, 'iPad, letterboxed');
    assert.equal(videoFrameSize({ width: 852, height: 150 })!.fits, false, 'landscape phone: YouTube opens instead');
    assert.equal(videoFrameSize({ width: 466, height: 230 })!.fits, false, 'iPhone Duo outer display');
  });

  it('a stage too small opens the video in YouTube; the stage never paints outside itself', () => {
    const hook = read('src/components/useWatchVideoAction.ts');
    assert.match(hook, /if \(!screenRef\.current\.fits\) return false;/);
    assert.match(read('src/app/player.tsx'), /videoContainer: \{[^}]*overflow: 'hidden',/);
  });
});

describe('Round 2, one transport while inline: other podcast actions hand back first', () => {
  it('CarPlay\'s and Siri\'s Play hand back playing; other actions hand back as the video was', async () => {
    assert.equal(handBackInlineVideo(), false);
    const h = harness();
    h.session.start(h.target);
    h.ready();
    h.report(837, YT_STATE.PLAYING);
    h.session.handle({ type: 'state', time: 838, state: YT_STATE.PAUSED, vid: YT_ID });
    await leaveInlineVideo();
    assert.deepEqual(h.calls.returned, [{ audioSec: 898, play: false }], 'a paused video leaves the podcast paused');
    const playing = harness();
    playing.session.start(playing.target);
    playing.report(837, YT_STATE.PLAYING);
    assert.equal(handBackInlineVideo(), true);
    await flush();
    assert.deepEqual(playing.calls.returned, [{ audioSec: 897, play: true }]);
    assert.match(read('src/engine/carplay/carplayBridge.ts'), /handBackInlineVideo\(\)/);
    assert.match(read('src/app/_layout.tsx'), /handBackInlineVideo\(\)/);
  });

  it('the store hands back before speed, sleep timers, clips, marks, plays and a link\'s time (Astra F22/F23, Carbon F8)', () => {
    const store = read('src/store/usePineStore.ts');
    const at = (marker: string) => store.slice(store.indexOf(marker), store.indexOf(marker) + 400);
    for (const action of [
      'setPlaybackSpeed: async (rate, saveToCurrentPodcast = false) => {',
      'cyclePlaybackSpeed: async () => {',
      'setSleepTimer: (mode) => {',
    ]) {
      assert.match(at(action), /leaveInlineVideo\(\)/, action);
    }
    // These set the podcast's place themselves: the video stops, keeping its place, with no
    // handback seek to race (final check, Neon F6, Carbon F5).
    for (const action of [
      'playEpisodeClip: async (episodeId, startMs, endMs) => {',
      'setEpisodePlayed: async (episodeId, played, options) => {',
      'playEpisode: async (episodeId, options) => {',
    ]) {
      assert.match(at(action).split('\n')[1], /stopInlineVideoHere\(\);/, action);
    }
    assert.match(at('resumeAtPosition: async () => {'), /await inline\.handBack\('audio_resumed'\);/);
  });

  it('a native player\'s status moves nothing while YouTube plays inline; its Play hands back (Neon F6, Astra F24)', () => {
    const store = read('src/store/usePineStore.ts');
    const listener = store.indexOf('audioController.setStatusListener((rawStatus) => {');
    const gate = store.indexOf('const inline = currentInlineTransport();', listener);
    assert.ok(gate > listener && gate < store.indexOf('takeStartCorrection(rawStatus.generation);', listener));
    assert.match(store.slice(gate, gate + 400), /if \(rawStatus\.isPlaying && !inlinePauseEcho\(inline\)\) inline\.handBack\('audio_resumed'\)[\s\S]{0,120}return;/);
  });

  it('a handback plays only if no newer listener action came during its seek (Astra F12), and says why it could not (Carbon F10)', () => {
    const hook = read('src/components/useWatchVideoAction.ts');
    assert.match(hook, /const seeking = store\.seekToMs\(audioSec \* 1000\);[\s\S]{0,200}const mark = getPlayIntentMark\(\);\s*await seeking;/);
    assert.match(hook, /if \(!play \|\| !stillOurs \|\| !noListenerActionSince\(mark\)\) return;/);
    assert.match(hook, /inlineBinding\.showHud\(err instanceof Error/);
  });

  it('the sync bar is a YouTube launch\'s, never shown over an inline video, and Reopen hands back first (Carbon F7)', () => {
    const hook = read('src/components/useWatchVideoAction.ts');
    assert.match(hook, /nudgeVisible: Boolean\(nudgeLaunch && nudgeLaunch\.episodeId === episodeId && !inlineHere\),/);
    assert.match(hook, /await leaveInlineVideo\(\);\s*await openExternalVideo\(nudgeLaunch/);
  });
});

describe('Round 2, YouTube\'s terms (Astra F6, F7)', () => {
  it('identifies Spruce by its registered app id, over HTTPS', () => {
    const app = JSON.parse(read('app.json')) as { expo: { ios: { bundleIdentifier: string }; android: { package: string } } };
    assert.equal(INLINE_PLAYER_ORIGIN, `https://${app.expo.ios.bundleIdentifier}`);
    assert.equal(app.expo.android.package, app.expo.ios.bundleIdentifier);
    assert.equal(inlineNavigation({ url: INLINE_PLAYER_ORIGIN, isTopFrame: true }), 'load');
    assert.equal(inlineNavigation({ url: 'https://com.spruceapp.player.example/x', isTopFrame: true }), 'open_outside');
  });

  it('asks before the first inline video loads, with the four links; nothing loads on Not Now', () => {
    assert.deepEqual(
      YOUTUBE_TERMS_LINKS.map((link) => link.url),
      [
        'https://www.youtube.com/t/terms',
        'https://policies.google.com/privacy',
        'https://spruceapp.fm/privacy/',
        'https://spruceapp.fm/terms/',
      ]
    );
    const hook = read('src/components/useWatchVideoAction.ts');
    assert.match(hook, /if \(!youtubeNoticeRead\(\)\) \{\s*onYoutubeNoticeNeeded\(\);\s*return true;/, 'no player until agreed');
    assert.match(hook, /openInline: undefined/, 'Watch on YouTube Instead opens it outside Spruce');
    const card = read('src/components/YoutubeNoticeCard.tsx');
    assert.match(card, /accessibilityLabel=\{YOUTUBE_NOTICE_AGREE\}/);
    assert.match(card, /accessibilityLabel=\{YOUTUBE_NOTICE_DECLINE\}/);
    assert.equal(YOUTUBE_NOTICE_AGREE, 'Agree and Watch');
  });

  it('remembers the agreement by version, so a later change asks again', () => {
    assert.equal(isCurrentYoutubeAgreement(YOUTUBE_NOTICE_VERSION), true);
    assert.equal(isCurrentYoutubeAgreement('1'), false, 'an older agreement');
    assert.equal(isCurrentYoutubeAgreement(null), false);
    assert.match(read('src/app/player.tsx'), /PineDatabase\.saveYoutubeAgreement\(YOUTUBE_NOTICE_VERSION\)/);
  });

  it('keeps the terms one tap away: the Video tab\'s link and Settings, About', () => {
    assert.match(read('src/app/player.tsx'), /onPress=\{showYoutubeTerms\}/);
    assert.match(read('src/app/settings/about.tsx'), /YOUTUBE_TERMS_LINKS\.map/);
  });
});

describe('Round 2, navigation (agy F6, Neon F7)', () => {
  it('reads each address', () => {
    const cases: [string, boolean | undefined, boolean, string][] = [
      ['about:blank', true, false, 'load'],
      [`${INLINE_PLAYER_ORIGIN}/`, true, false, 'load'],
      ['https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ', false, false, 'load'],
      ['https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ', undefined, false, 'load'],
      ['https://consent.google.com/x', undefined, false, 'load'],
      ['https://imasdk.googleapis.com/js/sdkloader/ima3.js', undefined, false, 'load'],
      ['https://s0.2mdn.net/x', undefined, false, 'load'],
      ['https://googleads.g.doubleclick.net/pagead/x', undefined, false, 'load'],
      ['https://example.com/landing', undefined, false, 'block'],
      ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', undefined, false, 'block'],
      ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', undefined, true, 'open_outside'],
      ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', true, false, 'open_outside'],
      ['http://example.com/', true, false, 'open_outside'],
      [INLINE_PLAYER_ORIGIN, undefined, true, 'open_outside'],
      ['spruce://open-episode', undefined, true, 'block'],
      ['intent://x#Intent;end', undefined, false, 'block'],
      ['youtube://watch', false, false, 'block'],
    ];
    for (const [url, isTopFrame, newWindow, expected] of cases) {
      assert.equal(inlineNavigation({ url, isTopFrame, newWindow }), expected, `${url} ${String(isTopFrame)} ${newWindow}`);
    }
  });

  it('the stage lets every address reach that rule', () => {
    const stage = read('src/components/InlineYoutubeStage.tsx');
    assert.match(stage, /originWhitelist=\{\['\*'\]\}/);
    assert.match(stage, /inlineNavigation\(\{ url, isTopFrame, newWindow \}\)/);
    assert.match(stage, /routeNavigation\(event\.nativeEvent\.targetUrl, true, true\);/);
  });
});

describe('Review F5 (agy): a video playing inline keeps the Video tab', () => {
  it('whatever the menu planned', () => {
    const spotify = { kind: 'spotify', url: 'https://open.spotify.com/episode/x', spotifyEpisodeId: 'x' } as const;
    const plan = { kind: 'discover', fallback: spotify } as const;
    assert.equal(knownVideoKind({ isVideo: false, hasFeedVideo: false, plan, inlineActive: false }), null);
    assert.equal(knownVideoKind({ isVideo: false, hasFeedVideo: false, plan, inlineActive: true }), 'youtube');
    assert.equal(
      knownVideoKind({ isVideo: false, hasFeedVideo: false, plan: { ...plan, serverVideoId: YT_ID }, inlineActive: false }),
      'youtube',
      'a YouTube video the server named stays the Video tab\'s (Astra F19)'
    );
  });
});

describe('Review F14 (agy): the artwork viewer reads well with VoiceOver', () => {
  it('reads the artwork and a Close button, and its escape gesture closes it', () => {
    const viewer = read('src/components/ArtworkViewerModal.tsx');
    assert.match(viewer, /accessibilityViewIsModal onAccessibilityEscape=\{onClose\}/);
    assert.match(viewer, /<Pressable style=\{StyleSheet\.absoluteFill\} onPress=\{onClose\} accessible=\{false\}/);
    assert.match(viewer, /accessibilityRole="button" accessibilityLabel="Close artwork"/);
  });
});

/** Files the player screen reaches (its own imports, components and screens, followed). */
function playerReachableFiles(): string[] {
  const seen = new Set<string>();
  const stack = [path.join(ROOT, 'src/app/player.tsx')];
  const resolve = (from: string, spec: string) => {
    const base = path.normalize(path.join(path.dirname(from), spec));
    return ['', '.ts', '.tsx', '/index.ts', '/index.tsx'].map((ext) => base + ext).find((file) => fs.existsSync(file) && fs.statSync(file).isFile());
  };
  while (stack.length > 0) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const match of fs.readFileSync(file, 'utf8').matchAll(/from '(\.[^']+)'/g)) {
      const next = resolve(file, match[1]);
      if (next && /\/src\/(components|app)\//.test(next)) stack.push(next);
    }
  }
  return [...seen];
}

describe('Final check (Neon + Carbon on dfe16bd)', () => {
  it('Neon F1: a paused heartbeat during the uncover wait keeps the wish to play', () => {
    const h = harness();
    h.session.start(h.target);
    h.ready();
    h.report(837, YT_STATE.PLAYING);
    h.session.setVisibility('covered');
    h.session.handle({ type: 'state', time: 838, state: YT_STATE.PAUSED, vid: YT_ID });
    h.session.setVisibility('visible');
    h.report(838, YT_STATE.PAUSED);
    h.liveTimers().find((timer) => timer.ms === UNCOVER_SETTLE_MS)!.fn();
    assert.deepEqual(h.calls.bridge, ['play', 'pause', 'play'], 'it plays on after the cover');
  });

  it('Neon F1: the listener\'s own pause in YouTube (a state change) still wants nothing', async () => {
    const h = harness();
    h.session.start(h.target);
    h.ready();
    h.report(837, YT_STATE.PLAYING);
    h.session.handle({ type: 'state', time: 840, state: YT_STATE.PAUSED, vid: YT_ID });
    await leaveInlineVideo();
    assert.equal(h.calls.returned[0].play, false);
  });

  it('Neon F2, Carbon F1: the terms are an in-app sheet of the four links and Close, never a dialog', () => {
    const player = read('src/app/player.tsx');
    assert.match(player, /const showYoutubeTerms = useCallback\(\(\) => setTermsSheetVisible\(true\), \[setTermsSheetVisible\]\);/);
    assert.match(player, /visible=\{termsSheetVisible\}[\s\S]{0,400}YOUTUBE_TERMS_LINKS\.map/);
    assert.match(player, /const sheetOpen =[^;]*\btermsSheetVisible\b/);
  });

  it('Neon F4, Carbon F3: no dialog in code the player reaches bypasses the cover', () => {
    const raw = playerReachableFiles()
      .filter((file) => !file.endsWith('useInlineCover.ts'))
      .filter((file) => /\bAlert\.alert\(/.test(fs.readFileSync(file, 'utf8')))
      .map((file) => path.relative(ROOT, file));
    assert.deepEqual(raw, []);
  });

  it('Neon F8, Carbon F8: the poster and the notice scroll on a short stage or with large text', () => {
    const player = read('src/app/player.tsx');
    assert.match(
      player,
      /<ScrollView[^>]*contentContainerStyle=\{styles\.posterScrollContent\}[^>]*>\s*\{noticeShown \? \(\s*<YoutubeNoticeCard[\s\S]*?<VideoPosterStage[\s\S]*?\{videoLabels\}\s*<\/ScrollView>/,
    );
    assert.match(player, /const posterFrame = useMemo\(\(\) => posterFrameSize\(videoFrame\), \[videoFrame\]\);/);
    assert.equal((player.match(/frame=\{posterFrame\}/g) ?? []).length, 2, 'the notice and the poster both');
  });

  it('Neon F8, Carbon F8: a stage too small for the player gives the poster and the notice the full width', () => {
    const fits = videoFrameSize({ width: 402, height: 440 });
    assert.equal(posterFrameSize(fits), fits, 'the poster matches the player when the player fits');
    const largeText = videoFrameSize({ width: 402, height: 170 });
    assert.equal(largeText?.fits, false);
    assert.equal(posterFrameSize(largeText), null, 'never a 60-point poster');
    assert.equal(posterFrameSize(null), null, 'not measured yet');
  });

  it('Neon F7, Carbon F9: the notice belongs to its episode, and never to a feed video', () => {
    const player = read('src/app/player.tsx');
    assert.match(player, /setArtworkViewerVisible\(false\);\s*setYoutubeNoticeVisible\(false\);/);
    assert.match(player, /const noticeShown = youtubeNoticeVisible && watchVideo\.knownVideo !== 'feed' && videoStage === 'poster';/);
    assert.match(player, /\{noticeShown \? \(\s*<YoutubeNoticeCard/);
  });

  it('Neon F6, Carbon F5: a play, the next episode, a mark or a clip keeps the video\'s place for the podcast', () => {
    const store = read('src/store/usePineStore.ts');
    const at = (marker: string) => store.slice(store.indexOf(marker), store.indexOf(marker) + 300);
    for (const action of [
      'playEpisode: async (episodeId, options) => {',
      'playNextEpisode: async () => {',
      'setEpisodePlayed: async (episodeId, played, options) => {',
      'playEpisodeClip: async (episodeId, startMs, endMs) => {',
    ]) {
      assert.match(at(action), /stopInlineVideoHere\(\)/, action);
    }
    const service = read('src/engine/notes/notesService.ts');
    for (const helper of ['async function resumeCurrentNoteEpisode', 'async function seekCurrentNoteEpisode']) {
      assert.match(service.slice(service.indexOf(helper), service.indexOf(helper) + 500), /stopInlineVideoHere\(\)/, helper);
    }
  });

  it('Neon F3: a playing status from before the podcast\'s pause never ends the video it made room for', () => {
    const store = read('src/store/usePineStore.ts');
    assert.match(store, /if \(rawStatus\.isPlaying && !inlinePauseEcho\(inline\)\) inline\.handBack\('audio_resumed'\)/);
  });

  it('Carbon F2: YouTube\'s fullscreen counts as seen; a stage too small pauses, never tears down', () => {
    const base = { focused: true, appState: 'active', covered: false, fits: true, fullscreen: false };
    assert.equal(inlineVisibility({ ...base, fits: false }), 'covered');
    assert.equal(inlineVisibility({ ...base, fits: false, fullscreen: true }), 'visible');
    assert.equal(inlineVisibility({ ...base, focused: false, fullscreen: true }), 'hidden');
    const html = buildYoutubeEmbedHtml({ videoId: YT_ID, startSec: 0, nonce: NONCE });
    assert.match(html, /document\.addEventListener\('fullscreenchange', onFullscreen\);/);
    assert.deepEqual(parseInlinePlayerMessage(JSON.stringify({ type: 'fullscreen', on: true, n: NONCE }), NONCE), { type: 'fullscreen', on: true });
    const h = harness();
    h.session.start(h.target);
    h.session.handle({ type: 'fullscreen', on: true });
    assert.equal(h.session.snapshot().fullscreen, true);
  });

  it('Carbon F4: a token after a hash route, or a login padded with escaped spaces, never leaves', () => {
    assert.equal(identifierCarriesToken('https://show.example.com/#/episodes/42?access_token=SECRET'), true);
    assert.equal(identifierCarriesToken('&#10;https://user:secret@show.example.com/ep/42&#10;'), true);
    assert.equal(identifierCarriesToken('https://show.example.com/#/episodes/42'), false);
  });

  it('Carbon F6: a note\'s clip or a link\'s time while the video plays uses podcast time and keeps its end', () => {
    const store = read('src/store/usePineStore.ts');
    const resume = store.slice(store.indexOf('resumeAtPosition: async () => {'));
    assert.match(resume.slice(0, 400), /const inline = currentInlineTransport\(\);\s*if \(inline\) \{\s*await inline\.handBack\('audio_resumed'\);/);
  });

  it('Carbon F7: covers are live tokens, cleared when the app leaves or the player goes', () => {
    clearInlineCovers();
    const release = coverInlinePlayer();
    coverInlinePlayer();
    assert.equal(inlineCoverCount(), 2);
    clearInlineCovers();
    assert.equal(inlineCoverCount(), 0);
    let changes = 0;
    const unsubscribe = subscribeInlineCovers(() => {
      changes += 1;
    });
    release();
    unsubscribe();
    assert.equal(inlineCoverCount(), 0, 'a release after the clear takes nothing below zero');
    assert.equal(changes, 0, 'and changes nothing');
    const player = read('src/app/player.tsx');
    assert.match(player, /if \(nextState === 'background'\) clearInlineCovers\(\);/);
  });
});

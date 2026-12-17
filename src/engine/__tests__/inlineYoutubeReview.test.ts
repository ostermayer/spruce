/**
 * Review of feat/inline-youtube f866ea1 (agy swarm, 2026-12-16): the inline player's position,
 * its visibility, its navigation, and the controls outside the player screen.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  createInlineVideoSession,
  currentInlineTransport,
  handBackInlineVideo,
  inlineNavigation,
  InlineVideoDeps,
  InlineVideoTarget,
  parseInlinePlayerMessage,
  START_MATCH_SEC,
  YT_STATE,
} from '../playback/inlineYoutube';
import { inlineVisibility, knownVideoKind } from '../playback/playerTabs';
import { youtubeVideoSource } from '../playback/videoSources';

const YT_ID = 'dQw4w9WgXcQ';
const AD_ID = 'abc123XYZ_-';
const offsets = [
  { audioStartSec: 0, videoStartSec: 0 },
  { audioStartSec: 600, videoStartSec: 540 },
  { audioStartSec: 1800, videoStartSec: 1650 },
];
const ROOT = path.resolve(__dirname, '../../..');
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

function harness() {
  const clock = { now: 1_000_000 };
  const calls = {
    returned: [] as { audioSec: number; play: boolean }[],
    shown: [] as number[],
    external: [] as InlineVideoTarget[],
    bridge: [] as string[],
  };
  const timers: { fn: () => void; cancelled: boolean }[] = [];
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
    schedule: (fn) => {
      const timer = { fn, cancelled: false };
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
  const report = (time: number, state: number, vid: string = YT_ID) =>
    session.handle({ type: 'time', time, state, vid });
  return { clock, calls, timers, session, target, report };
}

describe('Review F2: only the main video, once it really started, moves the podcast', () => {
  it('a player still loading reports 0: the podcast keeps its place', async () => {
    const h = harness();
    h.session.start(h.target);
    for (const state of [YT_STATE.UNSTARTED, YT_STATE.BUFFERING, YT_STATE.CUED]) h.report(0, state);
    assert.deepEqual(h.calls.shown, []);
    await h.session.backToAudio('user');
    assert.deepEqual(h.calls.returned, [{ audioSec: 900, play: true }], 'back where it was, not 0:00');
  });

  it('a pre-roll ad\'s time never counts, by its video id or far from the start', async () => {
    const h = harness();
    h.session.start(h.target);
    h.report(5, YT_STATE.PLAYING, AD_ID);
    h.report(9, YT_STATE.PLAYING, '');
    h.report(15, YT_STATE.ENDED, AD_ID);
    assert.deepEqual(h.calls.shown, [], 'an ad\'s seconds are no video seconds');
    assert.equal(h.session.snapshot().episodeId, 'A', 'an ad ending ends nothing');
    assert.equal(h.timers[0].cancelled, true, 'the player is up: an ad never times the embed out');
    h.report(837 + START_MATCH_SEC - 1, YT_STATE.PLAYING);
    h.report(900, YT_STATE.PLAYING);
    assert.deepEqual(h.calls.shown, [906, 960]);
    h.report(4, YT_STATE.PLAYING, AD_ID);
    assert.deepEqual(h.calls.shown, [906, 960], 'a mid-roll ad leaves the place');
    await h.session.backToAudio('user');
    assert.equal(h.calls.returned[0].audioSec, 960);
  });

  it('reads the video id the page reports, a valid one only', () => {
    const raw = (vid: unknown) => JSON.stringify({ type: 'time', time: 5, state: 1, vid });
    assert.deepEqual(parseInlinePlayerMessage(raw(AD_ID)), { type: 'time', time: 5, state: 1, vid: AD_ID });
    assert.deepEqual(parseInlinePlayerMessage(raw('<script>')), { type: 'time', time: 5, state: 1, vid: '' });
  });
});

describe('Review F4: the podcast\'s place follows the video at once', () => {
  it('a seek from the player shows its place before the video reports', () => {
    const h = harness();
    h.session.start(h.target);
    h.report(837, YT_STATE.PLAYING);
    currentInlineTransport()!.seekToAudioMs(1_900_000);
    assert.deepEqual(h.calls.bridge, ['seek 1750']);
    assert.equal(h.calls.shown.at(-1), 1900);
    currentInlineTransport()!.seekToAudioMs(1_930_000);
    assert.equal(h.calls.shown.at(-1), 1930, 'a second +30 counts from the first');
  });

  it('an embed that fails mid-video opens YouTube where the video was, not where it started', () => {
    const h = harness();
    h.session.start(h.target);
    h.report(837, YT_STATE.PLAYING);
    h.report(900, YT_STATE.PLAYING);
    h.clock.now += 60_000;
    h.session.handle({ type: 'error', code: 150 });
    assert.equal(h.calls.external[0].audioPositionSec, 1020);
  });
});

describe('Review F1: YouTube never plays unseen or under the player\'s sheets', () => {
  it('the player screen\'s state names what the inline video does', () => {
    assert.equal(inlineVisibility({ focused: true, appActive: true, sheetOpen: false }), 'visible');
    assert.equal(inlineVisibility({ focused: true, appActive: true, sheetOpen: true }), 'covered');
    assert.equal(inlineVisibility({ focused: true, appActive: false, sheetOpen: false }), 'covered', 'iOS inactive');
    assert.equal(inlineVisibility({ focused: false, appActive: true, sheetOpen: false }), 'hidden', 'a pushed screen');
  });

  it('a sheet over the player pauses the video, and its closing plays it on', () => {
    const h = harness();
    h.session.start(h.target);
    h.report(837, YT_STATE.PLAYING);
    h.session.setCovered(true);
    // The page reports at once after the pause command, before YouTube has paused (simulator).
    h.report(837.4, YT_STATE.PLAYING);
    h.report(838, YT_STATE.PAUSED);
    h.session.setCovered(false);
    assert.deepEqual(h.calls.bridge, ['pause', 'play']);
  });

  it('never plays a video the listener paused, and the app leaving still plays the podcast on', async () => {
    const paused = harness();
    paused.session.start(paused.target);
    paused.report(837, YT_STATE.PAUSED);
    paused.session.setCovered(true);
    paused.session.setCovered(false);
    assert.deepEqual(paused.calls.bridge, []);

    const leaving = harness();
    leaving.session.start(leaving.target);
    leaving.report(837, YT_STATE.PLAYING);
    leaving.session.setCovered(true);
    leaving.report(838, YT_STATE.PAUSED);
    await leaving.session.backToAudio('background');
    assert.equal(leaving.calls.returned[0].play, true, 'it was playing when the cover paused it');
  });

  it('the player wires sheets, focus and the app state to the session, and no overlay covers it', () => {
    const player = read('src/app/player.tsx');
    assert.match(player, /inlineVisibility\(\{ focused: isFocused, appActive, sheetOpen \}\)/);
    for (const sheet of ['artworkViewerVisible', 'speedSheetVisible', 'sleepSheetVisible', 'moreSheetVisible', 'episodeActionsVisible', 'zapModalVisible', 'notesCreditsVisible']) {
      assert.match(player, new RegExp(`const sheetOpen =[^;]*\\b${sheet}\\b`), sheet);
    }
    assert.match(player, /hudSpot === 'over_stage' \? \(\s*<TapSeekOverlay/);
    assert.match(player, /const watchKnownVideo = useCallback\(async \(\) => \{\s*clearTapSeekCombo\(\);/);
  });
});

describe('Review F6: the embed page loads in the web view; anything else opens outside or nowhere', () => {
  it('reads each navigation', () => {
    const cases: [string, boolean | undefined, string][] = [
      ['about:blank', true, 'load'],
      ['https://spruceapp.fm', true, 'load'],
      ['https://spruceapp.fm/', true, 'load'],
      ['https://spruceapp.fm.evil.example/x', true, 'open_outside'],
      ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', true, 'open_outside'],
      ['https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ', false, 'load'],
      ['https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ', undefined, 'load'],
      ['https://googleads.g.doubleclick.net/pagead/x', undefined, 'load'],
      ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', undefined, 'open_outside'],
      ['http://example.com/', true, 'open_outside'],
      ['spruce://open-episode?feed=x', true, 'block'],
      ['intent://x#Intent;end', undefined, 'block'],
      ['youtube://watch', false, 'block'],
    ];
    for (const [url, isTopFrame, expected] of cases) {
      assert.equal(inlineNavigation({ url, isTopFrame }), expected, `${url} (${String(isTopFrame)})`);
    }
  });

  it('the stage lets every address reach that rule', () => {
    const stage = read('src/components/InlineYoutubeStage.tsx');
    assert.match(stage, /originWhitelist=\{\['\*'\]\}/);
    assert.match(stage, /inlineNavigation\(\{ url, isTopFrame \}\)/);
    assert.match(stage, /onShouldStartLoadWithRequest=\{\(request\) =>\s*routeNavigation\(request\.url/);
    assert.match(stage, /onOpenWindow=\{\(event\) => \{\s*routeNavigation\(event\.nativeEvent\.targetUrl, true\);/);
  });
});

describe('Review F5, F7, F15: the video stays reachable, and Play from afar means the podcast', () => {
  it('a video playing inline shows the Video tab, whatever the menu planned', () => {
    const spotifyPlan = { kind: 'discover', fallback: { kind: 'spotify', url: 'https://open.spotify.com/episode/x', spotifyEpisodeId: 'x' } } as const;
    assert.equal(knownVideoKind({ isVideo: false, hasFeedVideo: false, plan: spotifyPlan, inlineActive: false }), null);
    assert.equal(knownVideoKind({ isVideo: false, hasFeedVideo: false, plan: spotifyPlan, inlineActive: true }), 'youtube');
  });

  it('CarPlay\'s and Siri\'s Play hand an inline video back to the podcast, playing', async () => {
    assert.equal(handBackInlineVideo(), false);
    const h = harness();
    h.session.start(h.target);
    h.report(837, YT_STATE.PLAYING);
    assert.equal(handBackInlineVideo(), true);
    await Promise.resolve();
    assert.deepEqual(h.calls.returned, [{ audioSec: 897, play: true }]);
    assert.match(read('src/engine/carplay/carplayBridge.ts'), /handBackInlineVideo\(\)/);
    assert.match(read('src/app/_layout.tsx'), /handBackInlineVideo\(\)/);
  });

  it('the lock screen\'s Play leaves the seek to the handback: no Resume-Back while a video plays inline', () => {
    const store = read('src/store/usePineStore.ts');
    const resume = store.slice(store.indexOf("if (transition !== 'external_resume') return;"));
    assert.ok(resume.indexOf('currentInlineTransport()') < resume.indexOf('resolveResumeBackTargetMs('));
  });

  it('a second start of the video already playing restarts nothing', () => {
    const h = harness();
    h.session.start(h.target);
    h.report(837, YT_STATE.PLAYING);
    assert.equal(h.session.start({ ...h.target, audioPositionSec: 950 }), true);
    assert.deepEqual(h.calls.returned, []);
    assert.equal(h.session.snapshot().phase, 'playing');
  });
});

describe('Review F14: the artwork viewer reads well with VoiceOver', () => {
  it('reads the artwork and a Close button, and its escape gesture closes it', () => {
    const viewer = read('src/components/ArtworkViewerModal.tsx');
    assert.match(viewer, /accessibilityViewIsModal onAccessibilityEscape=\{onClose\}/);
    assert.match(viewer, /<Pressable style=\{StyleSheet\.absoluteFill\} onPress=\{onClose\} accessible=\{false\}/);
    assert.match(viewer, /accessibilityRole="image" accessibilityLabel=\{`Artwork: \$\{title\}`\}/);
    assert.match(viewer, /accessibilityRole="button" accessibilityLabel="Close artwork"/);
  });
});

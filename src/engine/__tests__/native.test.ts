import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createRefCountedLifecycle } from '../carplay/carplayLifecycle';
import { buildCarPlayLibrarySnapshot, shouldApplyChapterCommand } from '../carplay/carplayModel';
import {
  acceptVideoEvent,
  AUDIO_UPDATE_INTERVAL_MS,
  computeNativeSmartSpeedSamplingWanted,
  computeSamplingWanted,
  computeVideoTimeUpdateInterval,
  createIdleSessionDeactivator,
  fallbackLevelerVolume,
  FINISH_IDLE_DEACTIVATE_MS,
  isSameVideoSource,
  isStaleAudioStatus,
  PAUSE_IDLE_DEACTIVATE_MS,
  VIDEO_ACTIVE_TIME_UPDATE_INTERVAL_SEC,
  VIDEO_BACKGROUND_TIME_UPDATE_INTERVAL_SEC,
  videoVoiceBoostActive,
  type NativeSamplingInput,
} from '../playback/playbackGuards';
import { createBuiltInPlaylists } from '../playlists/smartPlaylistEngine';
import {
  DEFAULT_GLOBAL_SETTINGS,
  DEFAULT_PODCAST_SETTINGS,
  type Episode,
  type Podcast,
} from '../../models/types';

// Regression tests for the 2026-12-04 multi-model review fixes (native batch).
describe('native review fixes', () => {
  it('test file is wired into npm test', () => {
    assert.ok(true);
  });
});

// ---- Playback and native audio (NAT-01..04, 06, 08, 11) ----

describe('stale player events (NAT-02)', () => {
  const loaded = { isLoaded: true, didJustFinish: false };

  it('drops a loaded status while the player has not loaded the new item', () => {
    assert.equal(isStaleAudioStatus(loaded, () => false), true);
    assert.equal(isStaleAudioStatus(loaded, () => true), false);
  });

  it('drops a finish that arrives before the new item was accepted', () => {
    assert.equal(isStaleAudioStatus({ isLoaded: true, didJustFinish: true }, () => true), true);
  });

  it('keeps unloaded statuses without reading the live player', () => {
    let reads = 0;
    const readLive = () => {
      reads += 1;
      return false;
    };
    assert.equal(isStaleAudioStatus({ isLoaded: false, didJustFinish: false }, readLive), false);
    assert.equal(reads, 0);
  });

  it('accepts Android video events once replaceAsync resolved for this generation', () => {
    const gate = { generation: 3, sourceGeneration: 3, swapGeneration: 0, waitsForItemSwap: false };
    assert.equal(acceptVideoEvent(gate), true);
    assert.equal(acceptVideoEvent({ ...gate, sourceGeneration: 2 }), false);
  });

  it('matches the swapped-in video by uri, ignoring percent-encoding', () => {
    const uri = 'https://cdn.example.com/a b/ep.mp4';
    assert.equal(isSameVideoSource(uri, { uri }), true);
    assert.equal(isSameVideoSource(uri, 'https://cdn.example.com/a%20b/ep.mp4'), true);
    assert.equal(isSameVideoSource(uri, { uri: 'https://cdn.example.com/other.mp4' }), false);
    assert.equal(isSameVideoSource(null, { uri }), false);
    assert.equal(isSameVideoSource(uri, null), false);
    assert.equal(isSameVideoSource(uri, 7), false);
  });

  it('waits on iOS until AVPlayer swapped the new item in', () => {
    const gate = { generation: 3, sourceGeneration: 3, swapGeneration: 2, waitsForItemSwap: true };
    assert.equal(acceptVideoEvent(gate), false);
    assert.equal(acceptVideoEvent({ ...gate, swapGeneration: 3 }), true);
    assert.equal(acceptVideoEvent({ ...gate, sourceGeneration: 2, swapGeneration: 3 }), false);
  });
});

describe('expo-audio sample tap (NAT-04)', () => {
  const base: NativeSamplingInput = {
    platform: 'ios',
    backend: 'audio',
    hasActiveEpisode: true,
    isLoaded: true,
    isPlaying: true,
    smartSpeed: false,
    voiceBoost: true,
    nativeVoiceBoostSupported: true,
  };

  it('keeps the iOS tap through pauses, stalls and item loads', () => {
    assert.equal(computeSamplingWanted({ ...base, isPlaying: false }), true);
    assert.equal(computeSamplingWanted({ ...base, isLoaded: false, isPlaying: false }), true);
  });

  it('never samples video or an empty player', () => {
    assert.equal(computeSamplingWanted({ ...base, backend: 'video' }), false);
    assert.equal(computeSamplingWanted({ ...base, hasActiveEpisode: false }), false);
  });

  it('turns the tap off when no feature needs it', () => {
    assert.equal(computeSamplingWanted({ ...base, voiceBoost: false }), false);
    assert.equal(computeSamplingWanted({ ...base, voiceBoost: false, smartSpeed: true }), true);
  });

  it('runs the Android Visualizer only while a loaded item plays', () => {
    const android = { ...base, platform: 'android', smartSpeed: true };
    assert.equal(computeSamplingWanted(android), true);
    assert.equal(computeSamplingWanted({ ...android, isPlaying: false }), false);
    assert.equal(computeSamplingWanted({ ...android, isLoaded: false }), false);
  });

  it('samples on Android for Voice Boost only when the JS leveler must run', () => {
    const android = { ...base, platform: 'android' };
    assert.equal(computeSamplingWanted(android), false);
    assert.equal(computeSamplingWanted({ ...android, nativeVoiceBoostSupported: false }), true);
  });
});

describe('Android video Voice Boost (NAT-08)', () => {
  const playing = { voiceBoostEnabled: true, isPlaying: true, finished: false, failed: false };

  it('follows remote pauses, the end of the video and errors', () => {
    assert.equal(videoVoiceBoostActive(playing), true);
    assert.equal(videoVoiceBoostActive({ ...playing, isPlaying: false }), false);
    assert.equal(videoVoiceBoostActive({ ...playing, finished: true }), false);
    assert.equal(videoVoiceBoostActive({ ...playing, failed: true }), false);
    assert.equal(videoVoiceBoostActive({ ...playing, voiceBoostEnabled: false }), false);
  });
});

describe('fallback leveler volume (NAT-11)', () => {
  it('keeps a muted player muted', () => {
    assert.equal(fallbackLevelerVolume(0, 0.5, 1), 0);
    assert.equal(fallbackLevelerVolume(Number.NaN, 0.5, 1), 0);
  });

  it('applies the leveler gain within [floor, 1]', () => {
    assert.equal(fallbackLevelerVolume(1, 0.35, 1), 0.35);
    assert.equal(fallbackLevelerVolume(0.8, 3, 1), 1);
  });

  it('never raises a volume the user set below the audible floor', () => {
    assert.ok(fallbackLevelerVolume(0.02, 0.35, 1) <= 0.02);
    assert.ok(fallbackLevelerVolume(0.02, 0.35, 1) > 0);
  });

  it('keeps the sleep-timer fade and its audible floor', () => {
    assert.equal(fallbackLevelerVolume(1, 1, 0.5), 0.5);
    assert.equal(fallbackLevelerVolume(1, 1, 0), 0.05);
    assert.equal(fallbackLevelerVolume(0.6, 1, 1), 0.6);
  });
});

describe('battery playback guards (Smart Speed meter, video ticks, idle session deactivation)', () => {
  it('uses 500ms foreground and 1000ms background video update cadences', () => {
    assert.equal(AUDIO_UPDATE_INTERVAL_MS, 500);
    assert.equal(VIDEO_ACTIVE_TIME_UPDATE_INTERVAL_SEC, 0.5);
    assert.equal(VIDEO_BACKGROUND_TIME_UPDATE_INTERVAL_SEC, 1.0);
    assert.equal(PAUSE_IDLE_DEACTIVATE_MS, 120_000);
    assert.equal(FINISH_IDLE_DEACTIVATE_MS, 3_000);
  });

  it('enables native Smart Speed sampling only while Smart Speed is on and audio is actively playing', () => {
    const playingAudio = {
      backend: 'audio' as const,
      hasActiveEpisode: true,
      isPlaying: true,
      smartSpeedEnabled: true,
    };
    assert.equal(computeNativeSmartSpeedSamplingWanted(playingAudio), true);
    assert.equal(computeNativeSmartSpeedSamplingWanted({ ...playingAudio, isPlaying: false }), false);
    assert.equal(computeNativeSmartSpeedSamplingWanted({ ...playingAudio, smartSpeedEnabled: false }), false);
    assert.equal(computeNativeSmartSpeedSamplingWanted({ ...playingAudio, backend: 'video' }), false);
    assert.equal(computeNativeSmartSpeedSamplingWanted({ ...playingAudio, hasActiveEpisode: false }), false);
  });

  it('throttles video time updates to 1s in background/PiP and stops them when paused or inactive', () => {
    const playingVideo = {
      backend: 'video' as const,
      hasActiveEpisode: true,
      isPlaying: true,
      inBackground: false,
    };
    assert.equal(computeVideoTimeUpdateInterval(playingVideo), 0.5);
    assert.equal(computeVideoTimeUpdateInterval({ ...playingVideo, inBackground: true }), 1.0);
    assert.equal(computeVideoTimeUpdateInterval({ ...playingVideo, isPlaying: false }), 0);
    assert.equal(computeVideoTimeUpdateInterval({ ...playingVideo, isPlaying: false, inBackground: true }), 0);
    assert.equal(computeVideoTimeUpdateInterval({ ...playingVideo, backend: 'audio' }), 0);
    assert.equal(computeVideoTimeUpdateInterval({ ...playingVideo, hasActiveEpisode: false }), 0);
  });

  it('deactivates audio session after idle pause, preserves earlier finish deadline, and cancels on play', () => {
    let clock = 1_000;
    let nextId = 1;
    const timers = new Map<number, { at: number; cb: () => void }>();
    let playing = false;
    let deactivations = 0;

    const deactivator = createIdleSessionDeactivator({
      canDeactivate: () => !playing,
      deactivate: () => {
        deactivations += 1;
      },
      now: () => clock,
      setTimer: (cb, ms) => {
        const id = nextId++;
        timers.set(id, { at: clock + ms, cb });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (handle) => {
        timers.delete(handle as unknown as number);
      },
    });

    const advance = (ms: number) => {
      clock += ms;
      for (const [id, entry] of [...timers.entries()]) {
        if (entry.at <= clock) {
          timers.delete(id);
          entry.cb();
        }
      }
    };

    // Brief pause (90s) then play cancels deactivation cleanly
    deactivator.schedule(PAUSE_IDLE_DEACTIVATE_MS);
    assert.equal(deactivator.isScheduled(), true);
    advance(90_000);
    assert.equal(deactivations, 0);
    deactivator.cancel();
    assert.equal(deactivator.isScheduled(), false);
    advance(60_000);
    assert.equal(deactivations, 0);

    // Extended pause (120s) deactivates once
    deactivator.schedule(PAUSE_IDLE_DEACTIVATE_MS);
    advance(120_000);
    assert.equal(deactivations, 1);
    assert.equal(deactivator.isScheduled(), false);

    // Finish (3s) followed by pause (120s) preserves the earlier 3s deadline
    deactivator.schedule(FINISH_IDLE_DEACTIVATE_MS);
    deactivator.schedule(PAUSE_IDLE_DEACTIVATE_MS);
    advance(3_000);
    assert.equal(deactivations, 2);

    // Playing state blocks stale timer callback
    deactivator.schedule(PAUSE_IDLE_DEACTIVATE_MS);
    playing = true;
    advance(120_000);
    assert.equal(deactivations, 2);

    // Immediate stopAndClear deactivation cancels pending timer and runs when stopped
    playing = false;
    deactivator.schedule(PAUSE_IDLE_DEACTIVATE_MS);
    deactivator.deactivateNow();
    assert.equal(deactivations, 3);
    assert.equal(deactivator.isScheduled(), false);
  });
});


// ---- CarPlay (NAT-05, 07, 09, 13..18) ----


function carPlayPodcast(): Podcast {
  return {
    id: 'cp_pod',
    feedUrl: 'https://example.com/feed.xml',
    title: 'Drive Show',
    author: 'Author',
    description: '',
    artworkUrl: '',
    categories: [],
    explicit: false,
    lastRefreshedAt: 0,
    subscribedAt: 0,
    updatedAt: 1000,
    settings: { ...DEFAULT_PODCAST_SETTINGS },
  };
}

function carPlayEpisode(overrides: Partial<Episode> = {}): Episode {
  return {
    id: 'cp_ep',
    podcastId: 'cp_pod',
    guid: 'cp_guid',
    title: 'Episode',
    description: '',
    pubDate: 1_800_000_000_000,
    durationMs: 20 * 60_000,
    positionMs: 0,
    mediaUrl: 'https://cdn.example.com/ep.mp3',
    mediaType: 'audio',
    mimeType: 'audio/mpeg',
    fileSizeBytes: 10_000_000,
    isPlayed: false,
    isStarred: false,
    downloadStatus: 'not_downloaded',
    downloadProgress: 0,
    chapters: [],
    bookmarks: [],
    addedAt: 1_800_000_000_000,
    ...overrides,
  };
}

describe('CarPlay bridge lifecycle (NAT-05)', () => {
  function trackedLifecycle() {
    const calls: string[] = [];
    const acquire = createRefCountedLifecycle(
      () => calls.push('attach'),
      () => calls.push('detach')
    );
    return { calls, acquire };
  }

  it('keeps the bridge attached when the phone mounts before the headless tree unmounts', () => {
    const { calls, acquire } = trackedLifecycle();
    const releaseHeadless = acquire();
    const releasePhone = acquire();
    releaseHeadless();
    assert.deepEqual(calls, ['attach']);
    releasePhone();
    assert.deepEqual(calls, ['attach', 'detach']);
  });

  it('re-attaches when the headless tree unmounts before the phone mounts', () => {
    const { calls, acquire } = trackedLifecycle();
    acquire()();
    acquire();
    assert.deepEqual(calls, ['attach', 'detach', 'attach']);
  });

  it('ignores a second release from the same mount', () => {
    const { calls, acquire } = trackedLifecycle();
    const releaseHeadless = acquire();
    const releasePhone = acquire();
    releaseHeadless();
    releaseHeadless();
    assert.deepEqual(calls, ['attach']);
    releasePhone();
    assert.deepEqual(calls, ['attach', 'detach']);
  });
});

describe('CarPlay chapter taps (NAT-15)', () => {
  it('applies a chapter tap only to the episode the row was built for', () => {
    assert.equal(shouldApplyChapterCommand({ episodeId: 'a', chapterStartMs: 600_000 }, 'a'), true);
    assert.equal(shouldApplyChapterCommand({ episodeId: 'a', chapterStartMs: 600_000 }, 'b'), false);
    assert.equal(shouldApplyChapterCommand({ chapterStartMs: 600_000 }, 'a'), false);
    assert.equal(shouldApplyChapterCommand({ episodeId: 'a', chapterStartMs: 600_000 }, null), false);
    assert.equal(shouldApplyChapterCommand({ episodeId: 'a', chapterStartMs: NaN }, 'a'), false);
  });
});

describe('CarPlay "Newest only" unplayed rule', () => {
  const DAY = 86_400_000;
  const subscribedAt = 1_800_000_000_000;
  const podcast = { ...carPlayPodcast(), subscribedAt };
  const dated = (id: string, offsetDays: number) =>
    carPlayEpisode({ id, guid: `g_${id}`, pubDate: subscribedAt + offsetDays * DAY, addedAt: subscribedAt });
  const episodes = [dated('old_a', -30), dated('old_b', -20), dated('newest', -1), dated('after', 1)];
  const playback = {
    currentEpisodeId: null,
    queueEpisodeIds: [],
    isPlaying: false,
    positionMs: 0,
    durationMs: 0,
    playbackSpeed: 1,
  };
  const snapshot = (playlists: ReturnType<typeof createBuiltInPlaylists>) =>
    buildCarPlayLibrarySnapshot({
      podcasts: [podcast],
      episodes,
      playlists,
      settings: DEFAULT_GLOBAL_SETTINGS,
      playback,
    });

  it('leaves older episodes of a new subscription out of Unplayed, like the phone', () => {
    const withPlaylist = snapshot(createBuiltInPlaylists());
    assert.deepEqual([...withPlaylist.unplayedEpisodeIds].sort(), ['after', 'newest']);
    const fallback = snapshot([]);
    assert.deepEqual([...fallback.unplayedEpisodeIds].sort(), ['after', 'newest']);
  });

  it('counts and orders a show by the same rule', () => {
    const [show] = snapshot([]).podcasts;
    assert.equal(show.subtitle, '2 unplayed');
    assert.deepEqual(show.episodeIds, ['after', 'newest', 'old_b', 'old_a']);
  });

  it('counts a backlog episode again once the listener touches it', () => {
    const touched = episodes.map((ep) => (ep.id === 'old_a' ? { ...ep, isStarred: true } : ep));
    const snap = buildCarPlayLibrarySnapshot({
      podcasts: [podcast],
      episodes: touched,
      playlists: [],
      settings: DEFAULT_GLOBAL_SETTINGS,
      playback,
    });
    assert.equal(snap.podcasts[0].subtitle, '3 unplayed');
  });
});

describe('CarPlay snapshot JSON (NAT-09)', () => {
  it('writes finite numbers and real booleans for every field native decodes', () => {
    const episode = carPlayEpisode({
      chapters: [
        { id: 'c1', title: 'Intro', startMs: NaN },
        { id: 'c2', title: 'Main', startMs: 60_000 },
      ],
    });
    const playlists = createBuiltInPlaylists().map((pl) => ({
      ...pl,
      isSmart: undefined as unknown as boolean,
    }));
    const snap = buildCarPlayLibrarySnapshot({
      podcasts: [carPlayPodcast()],
      episodes: [episode],
      playlists,
      settings: DEFAULT_GLOBAL_SETTINGS,
      playback: {
        currentEpisodeId: 'cp_ep',
        queueEpisodeIds: ['cp_ep'],
        isPlaying: true,
        positionMs: 0,
        durationMs: 0,
        playbackSpeed: 1,
      },
    });
    const wire = JSON.parse(JSON.stringify(snap));
    for (const ch of wire.nowPlaying.chapters) {
      assert.equal(typeof ch.startMs, 'number');
      assert.ok(Number.isFinite(ch.startMs));
    }
    assert.ok(wire.playlists.length > 0);
    for (const pl of wire.playlists) assert.equal(typeof pl.isSmart, 'boolean');
    for (const ep of Object.values(wire.episodes) as Record<string, unknown>[]) {
      for (const key of ['isPlayed', 'isDownloaded', 'isStarred', 'isExplicit']) {
        assert.equal(typeof ep[key], 'boolean', key);
      }
      assert.ok(Number.isFinite(ep.progress as number));
    }
  });
});

describe('Android release build: R8 keeps what is built by reflection', () => {
  const REPO_ROOT = path.resolve(__dirname, '../../..');
  type PluginEntry = string | [string, { android?: { extraProguardRules?: string } }];
  const plugins = (
    JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'app.json'), 'utf8')) as { expo: { plugins: PluginEntry[] } }
  ).expo.plugins;
  const buildProperties = plugins.find(
    (entry): entry is Exclude<PluginEntry, string> => Array.isArray(entry) && entry[0] === 'expo-build-properties'
  );
  const rules = buildProperties?.[1].android?.extraProguardRules ?? '';

  it('keeps the no-argument constructor of every Room database (WorkManager crashes at launch without it)', () => {
    assert.match(rules, /^-keep class \* extends androidx\.room\.RoomDatabase \{ <init>\(\); \}$/m);
  });

  it('keeps the constructors WorkManager calls by reflection', () => {
    assert.match(
      rules,
      /^-keep class \* extends androidx\.work\.ListenableWorker \{ public <init>\(android\.content\.Context, androidx\.work\.WorkerParameters\); \}$/m
    );
    assert.match(rules, /^-keep class \* extends androidx\.work\.InputMerger \{ public <init>\(\); \}$/m);
  });
});

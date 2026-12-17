import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  clampSpeed,
  formatSpeedLabel,
  formatSpeedRange,
  SPEED_LIMITS,
  SPEED_STEP,
  speedPresetsFor,
  stepSpeed,
} from '../playback/speedSteps';
import { resolveEffectivePlaybackRules } from '../downloads/retentionRules';
import { DEFAULT_GLOBAL_SETTINGS, DEFAULT_PODCAST_SETTINGS, Podcast } from '../../models/types';

describe('speedSteps', () => {
  it('seven steps up from 1 is exactly 1.35', () => {
    let speed = 1;
    for (let i = 0; i < 7; i++) {
      speed = stepSpeed(speed, 1, 'audio');
    }
    assert.equal(speed, 1.35);
    assert.equal(formatSpeedLabel(speed), '1.35x');
    assert.equal(SPEED_STEP, 0.05);
  });

  it('audio clamps 2.5 to 2 and video keeps it', () => {
    assert.equal(clampSpeed(2.5, 'audio'), 2);
    assert.equal(clampSpeed(2.5, 'video'), 2.5);
    assert.equal(clampSpeed(3.4, 'video'), 3);
    assert.deepEqual(SPEED_LIMITS, {
      audio: { min: 0.5, max: 2 },
      video: { min: 0.5, max: 3 },
    });
  });

  it('rounds 1.234 to 1.25', () => {
    assert.equal(clampSpeed(1.234, 'audio'), 1.25);
    assert.equal(clampSpeed(1.224, 'audio'), 1.2);
  });

  it('derives Help and picker speed ranges from SPEED_LIMITS and clarifies feed video vs YouTube without truncating', () => {
    assert.equal(formatSpeedRange('audio'), '0.5x–2x');
    assert.equal(formatSpeedRange('video'), '0.5x–3x');
    const picker = fs.readFileSync(path.resolve(__dirname, '../../../src/components/SpeedPicker.tsx'), 'utf8');
    const about = fs.readFileSync(path.resolve(__dirname, '../../../src/app/settings/about.tsx'), 'utf8');
    const ui = fs.readFileSync(path.resolve(__dirname, '../../../src/components/DowncastUI.tsx'), 'utf8');
    assert.match(picker, /formatSpeedRange\(media\)/);
    assert.match(
      about,
      /formatSpeedRange\('audio'\)\} audio, \$\{formatSpeedRange\('video'\)\} feed video \(YouTube uses its own speed control\)\. Hold for presets\. ⚡ trims silence\./
    );
    assert.match(about, /title="Speed \(1¼X\) & Smart Speed \(⚡\)"[\s\S]{0,260}subtitleNumberOfLines=\{0\}/);
    assert.match(ui, /subtitleNumberOfLines\?: number;/);
    assert.match(ui, /numberOfLines=\{subtitleNumberOfLines > 0 \? subtitleNumberOfLines : undefined\}/);
  });

  it('labels drop trailing zeros', () => {
    assert.equal(formatSpeedLabel(1), '1x');
    assert.equal(formatSpeedLabel(1.0), '1x');
    assert.equal(formatSpeedLabel(1.05), '1.05x');
    assert.equal(formatSpeedLabel(1.5), '1.5x');
    assert.equal(formatSpeedLabel(2.0), '2x');
  });

  it('stepping below 0.5 stays at 0.5 and above max stays at max', () => {
    assert.equal(stepSpeed(0.5, -1, 'audio'), 0.5);
    assert.equal(stepSpeed(0.5, -1, 'video'), 0.5);
    assert.equal(stepSpeed(2, 1, 'audio'), 2);
    assert.equal(stepSpeed(3, 1, 'video'), 3);
  });

  it('exposes the agreed audio and video presets', () => {
    assert.deepEqual(speedPresetsFor('audio'), [0.8, 1.0, 1.2, 1.5, 1.8, 2.0]);
    assert.deepEqual(speedPresetsFor('video'), [0.8, 1.0, 1.2, 1.5, 1.8, 2.0, 2.5, 3.0]);
  });

  it('clamps a 2.5x video override to 2.0x for audio without mutating the saved show override', () => {
    const podcast: Podcast = {
      id: 'pod-video',
      feedUrl: 'https://example.com/feed.xml',
      title: 'Mixed Show',
      author: 'Host',
      description: '',
      artworkUrl: '',
      categories: [],
      explicit: false,
      subscribedAt: 1,
      lastRefreshedAt: 1,
      settings: {
        ...DEFAULT_PODCAST_SETTINGS,
        playbackSpeed: 2.5,
      },
    };
    const audioRules = resolveEffectivePlaybackRules(podcast, DEFAULT_GLOBAL_SETTINGS, 'audio');
    const videoRules = resolveEffectivePlaybackRules(podcast, DEFAULT_GLOBAL_SETTINGS, 'video');
    assert.equal(audioRules.playbackSpeed, 2.0);
    assert.equal(videoRules.playbackSpeed, 2.5);
    assert.equal(podcast.settings.playbackSpeed, 2.5);
  });
});

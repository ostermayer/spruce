import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatTapSeekDuration,
  formatTapSeekOverlay,
  isTapSeekExpired,
  registerTapSeek,
  TAP_SEEK_COMBO_WINDOW_MS,
  tapSeekCumulativeSeconds,
  tapSeekStepSeconds,
  TapSeekState,
} from '../playback/tapSeek';
import { resolvePlayerTapZone } from '../playback/playerGestures';
import { DEFAULT_GLOBAL_SETTINGS, DEFAULT_OPEN_SCREEN } from '../../models/types';
import {
  normalizeBackupSettings,
  normalizeDefaultOpenScreen,
} from '../sync/backupValidation';

describe('tapSeek escalating tap-to-seek engine', () => {
  it('follows the exact escalation step schedule for taps 1 through 8+', () => {
    assert.equal(TAP_SEEK_COMBO_WINDOW_MS, 950);

    assert.equal(tapSeekStepSeconds(0), 0);
    assert.equal(tapSeekStepSeconds(-2), 0);
    assert.equal(tapSeekStepSeconds(Number.NaN), 0);

    const expectedSteps = [10, 20, 30, 60, 60, 120, 120, 120];
    const expectedTotals = [10, 30, 60, 120, 180, 300, 420, 540];
    for (let tap = 1; tap <= expectedSteps.length; tap += 1) {
      assert.equal(tapSeekStepSeconds(tap), expectedSteps[tap - 1]);
      assert.equal(tapSeekCumulativeSeconds(tap), expectedTotals[tap - 1]);
    }
  });

  it('anchors consecutive same-side taps to tap 1 even if native position lags behind', () => {
    const durationMs = 3_600_000; // 1 hour
    const anchorMs = 600_000; // 10:00
    let state: TapSeekState | null = null;
    const expectedTargetsSec = [610, 630, 660, 720, 780, 900, 1020];
    const expectedDeltasSec = [10, 30, 60, 120, 180, 300, 420];
    const expectedStepsSec = [10, 20, 30, 60, 60, 120, 120];

    for (let i = 0; i < expectedTargetsSec.length; i += 1) {
      // Simulate stale native player ticks still reporting the pre-seek anchor position
      state = registerTapSeek(state, {
        direction: 'right',
        nowMs: 10_000 + i * 250,
        currentPosMs: anchorMs + i * 100,
        durationMs,
      });
      assert.equal(state.tapCount, i + 1);
      assert.equal(state.anchorPosMs, anchorMs);
      assert.equal(state.targetPosMs, expectedTargetsSec[i] * 1000);
      assert.equal(state.actualDeltaMs, expectedDeltasSec[i] * 1000);
      assert.equal(state.actualDeltaSeconds, expectedDeltasSec[i]);
      assert.equal(state.actualStepSeconds, expectedStepsSec[i]);
      assert.equal(state.hitBoundary, false);
      assert.equal(state.wasClamped, false);
    }
  });

  it('accumulates symmetrically when tapping left (rewind)', () => {
    const durationMs = 3_600_000;
    const anchorMs = 1_200_000; // 20:00
    let state: TapSeekState | null = null;
    const expectedTotalsSec = [10, 30, 60, 120, 180, 300];

    for (let i = 0; i < expectedTotalsSec.length; i += 1) {
      state = registerTapSeek(state, {
        direction: 'left',
        nowMs: 5_000 + i * 300,
        currentPosMs: anchorMs,
        durationMs,
      });
      assert.equal(state.direction, 'left');
      assert.equal(state.tapCount, i + 1);
      assert.equal(state.anchorPosMs, anchorMs);
      assert.equal(state.targetPosMs, anchorMs - expectedTotalsSec[i] * 1000);
      assert.equal(state.actualDeltaMs, -expectedTotalsSec[i] * 1000);
      assert.equal(state.actualDeltaSeconds, expectedTotalsSec[i]);
    }
  });

  it('extends within the 950ms combo window and resets after expiry', () => {
    const t0 = 1_000;
    const tap1 = registerTapSeek(null, {
      direction: 'right',
      nowMs: t0,
      currentPosMs: 100_000,
      durationMs: 1_000_000,
    });
    assert.equal(isTapSeekExpired(tap1, t0 + TAP_SEEK_COMBO_WINDOW_MS), false);
    assert.equal(isTapSeekExpired(tap1, t0 + TAP_SEEK_COMBO_WINDOW_MS + 1), true);
    assert.equal(isTapSeekExpired(tap1, t0 - 1), true);
    assert.equal(isTapSeekExpired(null, t0), true);

    // Exact boundary tap (t0 + 950ms) still extends the combo
    const tap2 = registerTapSeek(tap1, {
      direction: 'right',
      nowMs: t0 + TAP_SEEK_COMBO_WINDOW_MS,
      currentPosMs: 110_000,
      durationMs: 1_000_000,
    });
    assert.equal(tap2.tapCount, 2);
    assert.equal(tap2.anchorPosMs, 100_000);
    assert.equal(tap2.targetPosMs, 130_000);

    // Tap arriving 1ms past the combo window starts a brand-new combo at currentPosMs
    const fresh = registerTapSeek(tap2, {
      direction: 'right',
      nowMs: tap2.lastTapAtMs + TAP_SEEK_COMBO_WINDOW_MS + 1,
      currentPosMs: 132_000,
      durationMs: 1_000_000,
    });
    assert.equal(fresh.tapCount, 1);
    assert.equal(fresh.anchorPosMs, 132_000);
    assert.equal(fresh.targetPosMs, 142_000);
    assert.equal(fresh.actualDeltaSeconds, 10);
  });

  it('immediately resets to a fresh tap-1 combo when switching sides mid-combo', () => {
    const right1 = registerTapSeek(null, {
      direction: 'right',
      nowMs: 1_000,
      currentPosMs: 300_000,
      durationMs: 1_000_000,
    });
    const right2 = registerTapSeek(right1, {
      direction: 'right',
      nowMs: 1_200,
      currentPosMs: 310_000,
      durationMs: 1_000_000,
    });
    assert.equal(right2.tapCount, 2);
    assert.equal(right2.targetPosMs, 330_000);

    // Switch to left 150ms later -> fresh tap 1 anchored at current position (330_000)
    const left1 = registerTapSeek(right2, {
      direction: 'left',
      nowMs: 1_350,
      currentPosMs: 330_000,
      durationMs: 1_000_000,
    });
    assert.equal(left1.direction, 'left');
    assert.equal(left1.tapCount, 1);
    assert.equal(left1.anchorPosMs, 330_000);
    assert.equal(left1.targetPosMs, 320_000);
    assert.equal(left1.actualDeltaSeconds, 10);

    // Switch immediately back to right -> fresh tap 1 anchored at 320_000
    const rightAgain = registerTapSeek(left1, {
      direction: 'right',
      nowMs: 1_500,
      currentPosMs: 320_000,
      durationMs: 1_000_000,
    });
    assert.equal(rightAgain.direction, 'right');
    assert.equal(rightAgain.tapCount, 1);
    assert.equal(rightAgain.anchorPosMs, 320_000);
    assert.equal(rightAgain.targetPosMs, 330_000);
  });

  it('clamps cleanly at 0 and at episode durationMs, and handles unknown duration', () => {
    // Clamping near start (0:05)
    const nearStart = registerTapSeek(null, {
      direction: 'left',
      nowMs: 1_000,
      currentPosMs: 5_000,
      durationMs: 600_000,
    });
    assert.equal(nearStart.targetPosMs, 0);
    assert.equal(nearStart.actualDeltaMs, -5_000);
    assert.equal(nearStart.actualDeltaSeconds, 5);
    assert.equal(nearStart.hitBoundary, true);
    assert.equal(nearStart.wasClamped, true);
    assert.deepEqual(formatTapSeekOverlay(nearStart), {
      primary: '« 5s',
      hint: 'At start',
    });

    // Already at 0:00
    const atStart = registerTapSeek(null, {
      direction: 'left',
      nowMs: 1_000,
      currentPosMs: 0,
      durationMs: 600_000,
    });
    assert.equal(atStart.targetPosMs, 0);
    assert.equal(atStart.actualDeltaSeconds, 0);
    assert.equal(atStart.hitBoundary, true);
    assert.deepEqual(formatTapSeekOverlay(atStart), {
      primary: '« Start',
      hint: null,
    });

    // Exact landing on 0:00 then second tap clamps with 0 additional delta
    const exactStart1 = registerTapSeek(null, {
      direction: 'left',
      nowMs: 1_000,
      currentPosMs: 10_000,
      durationMs: 600_000,
    });
    assert.equal(exactStart1.targetPosMs, 0);
    assert.equal(exactStart1.hitBoundary, true);
    assert.equal(exactStart1.wasClamped, false);
    assert.deepEqual(formatTapSeekOverlay(exactStart1), {
      primary: '« 10s',
      hint: null,
    });
    const exactStart2 = registerTapSeek(exactStart1, {
      direction: 'left',
      nowMs: 1_200,
      currentPosMs: 0,
      durationMs: 600_000,
    });
    assert.equal(exactStart2.targetPosMs, 0);
    assert.equal(exactStart2.actualDeltaSeconds, 10);
    assert.equal(exactStart2.actualStepSeconds, 0);
    assert.equal(exactStart2.wasClamped, true);
    assert.deepEqual(formatTapSeekOverlay(exactStart2), {
      primary: '« 10s',
      hint: 'At start',
    });

    // Clamping near episode end
    const nearEnd1 = registerTapSeek(null, {
      direction: 'right',
      nowMs: 1_000,
      currentPosMs: 585_000,
      durationMs: 600_000,
    });
    assert.equal(nearEnd1.targetPosMs, 595_000);
    assert.equal(nearEnd1.wasClamped, false);

    const nearEnd2 = registerTapSeek(nearEnd1, {
      direction: 'right',
      nowMs: 1_200,
      currentPosMs: 595_000,
      durationMs: 600_000,
    });
    assert.equal(nearEnd2.targetPosMs, 600_000);
    assert.equal(nearEnd2.actualDeltaSeconds, 15);
    assert.equal(nearEnd2.actualStepSeconds, 5);
    assert.equal(nearEnd2.hitBoundary, true);
    assert.equal(nearEnd2.wasClamped, true);
    assert.deepEqual(formatTapSeekOverlay(nearEnd2), {
      primary: '15s »',
      hint: 'At end',
    });

    // Already at end
    const atEnd = registerTapSeek(null, {
      direction: 'right',
      nowMs: 1_000,
      currentPosMs: 600_000,
      durationMs: 600_000,
    });
    assert.equal(atEnd.targetPosMs, 600_000);
    assert.equal(atEnd.actualDeltaSeconds, 0);
    assert.deepEqual(formatTapSeekOverlay(atEnd), {
      primary: 'End »',
      hint: null,
    });

    // Unknown duration (durationMs === 0 / undefined): right seeks unclamped, left clamps at 0
    const unknownDurRight = registerTapSeek(null, {
      direction: 'right',
      nowMs: 1_000,
      currentPosMs: 120_000,
      durationMs: 0,
    });
    assert.equal(unknownDurRight.targetPosMs, 130_000);
    assert.equal(unknownDurRight.hitBoundary, false);

    const unknownDurLeft = registerTapSeek(null, {
      direction: 'left',
      nowMs: 1_000,
      currentPosMs: 4_000,
    });
    assert.equal(unknownDurLeft.targetPosMs, 0);
    assert.equal(unknownDurLeft.actualDeltaSeconds, 4);
    assert.equal(unknownDurLeft.wasClamped, true);
  });

  it('formats durations and overlay escalation hints cleanly', () => {
    assert.equal(formatTapSeekDuration(0), '0s');
    assert.equal(formatTapSeekDuration(-5), '0s');
    assert.equal(formatTapSeekDuration(Number.NaN), '0s');
    assert.equal(formatTapSeekDuration(10), '10s');
    assert.equal(formatTapSeekDuration(30), '30s');
    assert.equal(formatTapSeekDuration(60), '1m');
    assert.equal(formatTapSeekDuration(90), '1m 30s');
    assert.equal(formatTapSeekDuration(120), '2m');
    assert.equal(formatTapSeekDuration(180), '3m');
    assert.equal(formatTapSeekDuration(300), '5m');
    assert.equal(formatTapSeekDuration(3600), '1h');
    assert.equal(formatTapSeekDuration(3660), '1h 1m');
    assert.equal(formatTapSeekDuration(3690), '1h 1m 30s');

    let state: TapSeekState | null = null;
    const expectedRight = [
      { primary: '10s »', hint: null },
      { primary: '30s »', hint: '+20s · 2×' },
      { primary: '1m »', hint: '+30s · 3×' },
      { primary: '2m »', hint: '+1m · 4×' },
      { primary: '3m »', hint: '+1m · 5×' },
      { primary: '5m »', hint: '+2m · 6×' },
    ];
    for (let i = 0; i < expectedRight.length; i += 1) {
      state = registerTapSeek(state, {
        direction: 'right',
        nowMs: 1_000 + i * 200,
        currentPosMs: 100_000,
        durationMs: 3_600_000,
      });
      assert.deepEqual(formatTapSeekOverlay(state), expectedRight[i]);
    }

    let leftState: TapSeekState | null = null;
    leftState = registerTapSeek(leftState, {
      direction: 'left',
      nowMs: 1_000,
      currentPosMs: 600_000,
      durationMs: 3_600_000,
    });
    assert.deepEqual(formatTapSeekOverlay(leftState), {
      primary: '« 10s',
      hint: null,
    });
    leftState = registerTapSeek(leftState, {
      direction: 'left',
      nowMs: 1_200,
      currentPosMs: 590_000,
      durationMs: 3_600_000,
    });
    assert.deepEqual(formatTapSeekOverlay(leftState), {
      primary: '« 30s',
      hint: '-20s · 2×',
    });
  });

  it('pairs cleanly with resolvePlayerTapZone left/center/right splits', () => {
    assert.equal(resolvePlayerTapZone(20, 400), 'left');
    assert.equal(resolvePlayerTapZone(200, 400), 'center');
    assert.equal(resolvePlayerTapZone(380, 400), 'right');
  });

  it('resets combo immediately to tap 1 when episodeId changes mid-combo (auto-advance guard)', () => {
    const ep1Tap1 = registerTapSeek(null, {
      direction: 'right',
      nowMs: 1_000,
      currentPosMs: 500_000,
      durationMs: 600_000,
      episodeId: 'ep_1',
    });
    const ep1Tap2 = registerTapSeek(ep1Tap1, {
      direction: 'right',
      nowMs: 1_200,
      currentPosMs: 510_000,
      durationMs: 600_000,
      episodeId: 'ep_1',
    });
    assert.equal(ep1Tap2.episodeId, 'ep_1');
    assert.equal(ep1Tap2.tapCount, 2);
    assert.equal(ep1Tap2.anchorPosMs, 500_000);
    assert.equal(ep1Tap2.targetPosMs, 530_000);

    // Episode auto-advances to ep_2 within the 950ms combo window -> must NOT carry ep_1 anchor!
    const ep2Tap1 = registerTapSeek(ep1Tap2, {
      direction: 'right',
      nowMs: 1_400,
      currentPosMs: 3_000,
      durationMs: 1_200_000,
      episodeId: 'ep_2',
    });
    assert.equal(ep2Tap1.episodeId, 'ep_2');
    assert.equal(ep2Tap1.tapCount, 1);
    assert.equal(ep2Tap1.anchorPosMs, 3_000);
    assert.equal(ep2Tap1.targetPosMs, 13_000);
    assert.equal(ep2Tap1.actualDeltaSeconds, 10);
  });
});

describe('showSkipButtonsOnPlayer GlobalSettings default and backup validation', () => {
  it('defaults showSkipButtonsOnPlayer to false in DEFAULT_GLOBAL_SETTINGS', () => {
    assert.equal(DEFAULT_GLOBAL_SETTINGS.showSkipButtonsOnPlayer, false);
  });

  it('normalizes showSkipButtonsOnPlayer safely across older and malformed backups', () => {
    // Older backup without the field
    const fromLegacy = normalizeBackupSettings({ theme: 'dark' });
    assert.equal(fromLegacy.showSkipButtonsOnPlayer, false);
    assert.equal(fromLegacy.theme, 'dark');

    // Explicit booleans preserved
    assert.equal(
      normalizeBackupSettings({ showSkipButtonsOnPlayer: true }).showSkipButtonsOnPlayer,
      true
    );
    assert.equal(
      normalizeBackupSettings({ showSkipButtonsOnPlayer: false }).showSkipButtonsOnPlayer,
      false
    );

    // Invalid types safely fall back to false
    assert.equal(
      normalizeBackupSettings({ showSkipButtonsOnPlayer: 'true' }).showSkipButtonsOnPlayer,
      false
    );
    assert.equal(
      normalizeBackupSettings({ showSkipButtonsOnPlayer: 1 }).showSkipButtonsOnPlayer,
      false
    );
    assert.equal(
      normalizeBackupSettings({ showSkipButtonsOnPlayer: null }).showSkipButtonsOnPlayer,
      false
    );
    assert.equal(
      normalizeBackupSettings({ showSkipButtonsOnPlayer: {} }).showSkipButtonsOnPlayer,
      false
    );
    assert.equal(normalizeBackupSettings(null).showSkipButtonsOnPlayer, false);
  });
});

describe('defaultOpenScreen GlobalSettings default and backup validation', () => {
  it('defaults defaultOpenScreen to the Unplayed playlist', () => {
    assert.deepEqual(DEFAULT_OPEN_SCREEN, { type: 'playlist', playlistId: 'pl_unplayed' });
    assert.deepEqual(DEFAULT_GLOBAL_SETTINGS.defaultOpenScreen, {
      type: 'playlist',
      playlistId: 'pl_unplayed',
    });
  });

  it('normalizes valid, legacy-missing, and malformed defaultOpenScreen values cleanly', () => {
    // Older backup missing defaultOpenScreen
    const fromLegacy = normalizeBackupSettings({ theme: 'dark' });
    assert.deepEqual(fromLegacy.defaultOpenScreen, {
      type: 'playlist',
      playlistId: 'pl_unplayed',
    });

    // Podcasts choice preserves discriminated shape without leaking playlistId
    const podcastsSetting = normalizeBackupSettings({
      defaultOpenScreen: { type: 'podcasts' },
    });
    assert.deepEqual(podcastsSetting.defaultOpenScreen, { type: 'podcasts' });
    assert.equal('playlistId' in podcastsSetting.defaultOpenScreen, false);

    // Custom playlist choice preserved and trimmed
    const customPlaylist = normalizeBackupSettings({
      defaultOpenScreen: { type: 'playlist', playlistId: ' pl_commute ' },
    });
    assert.deepEqual(customPlaylist.defaultOpenScreen, {
      type: 'playlist',
      playlistId: 'pl_commute',
    });

    // Invalid / malformed shapes fall back cleanly to Unplayed
    const malformedInputs: unknown[] = [
      null,
      undefined,
      'podcasts',
      42,
      [],
      {},
      { type: 'unknown' },
      { type: 'playlist' },
      { type: 'playlist', playlistId: '' },
      { type: 'playlist', playlistId: '   ' },
      { type: 'playlist', playlistId: 123 },
    ];
    for (const bad of malformedInputs) {
      assert.deepEqual(normalizeDefaultOpenScreen(bad), {
        type: 'playlist',
        playlistId: 'pl_unplayed',
      });
      assert.deepEqual(normalizeBackupSettings({ defaultOpenScreen: bad }).defaultOpenScreen, {
        type: 'playlist',
        playlistId: 'pl_unplayed',
      });
    }
  });
});

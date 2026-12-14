import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { keyReplacementRisk, LOW_CREDITS_MICROS, shouldShowCreditsBar } from '../notes/creditsDisplay';

describe('creditsDisplay', () => {
  it('hidden at 1.01 dollars', () => {
    assert.equal(shouldShowCreditsBar(1_010_000), false);
    assert.equal(shouldShowCreditsBar(LOW_CREDITS_MICROS + 1), false);
  });

  it('shown at exactly 1 dollar and below', () => {
    assert.equal(LOW_CREDITS_MICROS, 1_000_000);
    assert.equal(shouldShowCreditsBar(1_000_000), true);
    assert.equal(shouldShowCreditsBar(500_000), true);
    assert.equal(shouldShowCreditsBar(0), true);
    assert.equal(shouldShowCreditsBar(-1), true);
  });

  it('shown with no wallet or non-finite balance', () => {
    assert.equal(shouldShowCreditsBar(null), true);
    assert.equal(shouldShowCreditsBar(undefined), true);
    assert.equal(shouldShowCreditsBar(Number.NaN), true);
  });
});

describe('restoring a different key asks first (1.0.2 review: Astra F5)', () => {
  const synced = 1_700_000_000_000;
  it('asks for a balance, a top-up still being confirmed, and a balance never checked', () => {
    assert.equal(keyReplacementRisk({ balanceMicros: 3_000_000, lastSyncedAt: synced }, false), 'balance');
    assert.equal(keyReplacementRisk({ balanceMicros: 0, lastSyncedAt: synced }, true), 'pending_topup');
    // A failed swap's leftovers, or a launch before any refresh: a cached zero proves nothing.
    assert.equal(keyReplacementRisk({ balanceMicros: 0, lastSyncedAt: null }, false), 'unknown_balance');
  });

  it('switches at once when the key in use was checked and holds nothing', () => {
    assert.equal(keyReplacementRisk({ balanceMicros: 0, lastSyncedAt: synced }, false), null);
  });
});

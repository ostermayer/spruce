import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  creditsOnOtherKeyMessage,
  invoiceOnKeyChange,
  keyReplacementRisk,
  LOW_CREDITS_MICROS,
  shouldShowCreditsBar,
} from '../notes/creditsDisplay';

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

describe('a top-up paid to a key not in use says where its credits went (1.0.2 review round 2)', () => {
  it('names the removed key, or a different key, and how to get the credits back', () => {
    assert.match(creditsOnOtherKeyMessage(false), /recovery key that was removed/);
    assert.match(creditsOnOtherKeyMessage(false), /Restore that key to get them back/);
    assert.match(creditsOnOtherKeyMessage(true), /different recovery key/);
    for (const keyInUse of [false, true]) {
      assert.doesNotMatch(creditsOnOtherKeyMessage(keyInUse), /lightning|bitcoin|sats|invoice/i);
    }
  });
});

describe('the credits sheet drops an invoice whose key left use (1.0.2 review round 3: Carbon F1, Astra F3)', () => {
  const KEY_A = `pine_${'a'.repeat(64)}`;
  const KEY_B = `pine_${'b'.repeat(64)}`;
  const payable = { invoiceKey: KEY_A, phase: 'invoice_ready', status: 'New' };
  const paying = { ...payable, status: 'Processing' };
  const settled = { invoiceKey: KEY_A, phase: 'settled', status: 'Settled' };

  it('keeps the invoice while its key is in use', () => {
    for (const view of [payable, paying, settled]) assert.equal(invoiceOnKeyChange(view, KEY_A), 'keep');
  });

  it('a removed key: an unpaid invoice goes back to the pack choice, a paid one says where its credits went', () => {
    assert.equal(invoiceOnKeyChange(payable, null), 'back_to_packs');
    assert.equal(invoiceOnKeyChange({ ...payable, phase: 'invoice_expired', status: 'Expired' }, null), 'back_to_packs');
    assert.equal(invoiceOnKeyChange(paying, null), 'show_other_key');
    assert.equal(invoiceOnKeyChange(settled, null), 'show_other_key');
  });

  it('a key replaced by a restore: the same', () => {
    assert.equal(invoiceOnKeyChange(payable, KEY_B), 'back_to_packs');
    assert.equal(invoiceOnKeyChange(paying, KEY_B), 'show_other_key');
    assert.equal(invoiceOnKeyChange(settled, KEY_B), 'show_other_key');
    assert.equal(invoiceOnKeyChange({ ...settled, phase: 'other_wallet' }, KEY_B), 'show_other_key');
  });

  it('an invoice that names no key is never taken for the key in use', () => {
    assert.equal(invoiceOnKeyChange({ ...payable, invoiceKey: undefined }, KEY_B), 'back_to_packs');
  });
});

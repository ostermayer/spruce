import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  creditsOnOtherKeyMessage,
  invoiceOnKeyChange,
  invoiceStillShown,
  keyReplacementMessage,
  keyReplacementRisk,
  LOW_CREDITS_MICROS,
  paidKeyBackInUse,
  ReplacementRisk,
  replacementRiskToConfirm,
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
    // Its poll saw it paid, and the key went while the sheet credited it (round 4: Neon F4).
    assert.equal(invoiceOnKeyChange({ ...payable, status: 'Settled' }, null), 'show_other_key');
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

describe('a poll or quote answer acts only for the invoice on the sheet, of the key in use (1.0.2 review round 4: Neon F4)', () => {
  const KEY_A = `pine_${'a'.repeat(64)}`;
  const KEY_B = `pine_${'b'.repeat(64)}`;
  const invoice = { invoiceId: 'inv_a', creditKey: KEY_A };

  it('the invoice on the sheet, its key in use', () => {
    assert.equal(invoiceStillShown(invoice, 'inv_a', KEY_A), true);
  });

  it('not once its key was removed or replaced, before the sheet has drawn again', () => {
    assert.equal(invoiceStillShown(invoice, 'inv_a', null), false);
    assert.equal(invoiceStillShown(invoice, 'inv_a', KEY_B), false);
  });

  it('not once another invoice, or none, is on the sheet', () => {
    assert.equal(invoiceStillShown(invoice, 'inv_b', KEY_A), false);
    assert.equal(invoiceStillShown(invoice, null, KEY_A), false);
  });

  it('never for an invoice that names no key', () => {
    assert.equal(invoiceStillShown({ invoiceId: 'inv_a' }, 'inv_a', KEY_A), false);
  });
});

describe('the other-key message goes once that key is in use again (1.0.2 review round 4: Carbon F7)', () => {
  const KEY_A = `pine_${'a'.repeat(64)}`;
  const KEY_B = `pine_${'b'.repeat(64)}`;

  it('a restore of the paid key brings its credits back on screen', () => {
    assert.equal(paidKeyBackInUse(KEY_A, KEY_A), true);
  });

  it('stays while no key, or another key, is in use', () => {
    assert.equal(paidKeyBackInUse(KEY_A, null), false);
    assert.equal(paidKeyBackInUse(KEY_A, KEY_B), false);
    assert.equal(paidKeyBackInUse(null, null), false);
    assert.equal(paidKeyBackInUse(null, KEY_A), false);
  });
});

describe('a restore asks again when the risk changed since the listener agreed (build 14: Astra F1)', () => {
  const KEY_A = `pine_${'a'.repeat(64)}`;
  const KEY_B = `pine_${'b'.repeat(64)}`;
  const wallet = { creditKey: KEY_A, balanceMicros: 0, lastSyncedAt: 1 };
  const topup = [{ invoiceId: 'inv_1', creditKey: KEY_A }];
  const asks = (now: Partial<typeof wallet>, pending: typeof topup | null, accepted: ReplacementRisk | null) =>
    replacementRiskToConfirm({ ...wallet, ...now }, KEY_B, pending, accepted);

  it('asks for a top-up on the key in use, not for one of another key', () => {
    assert.deepEqual(asks({}, topup, null)?.pendingIds, ['inv_1']);
    const others = [{ invoiceId: 'inv_b', creditKey: KEY_B }, { invoiceId: 'inv_none' }];
    assert.equal(replacementRiskToConfirm(wallet, KEY_B, others, null), null);
  });

  it('asks once for what was seen, again when it grew (review round 1: Carbon F6)', () => {
    const seen = asks({ balanceMicros: 5 }, topup, null);
    assert.ok(seen);
    assert.equal(asks({ balanceMicros: 5 }, topup, seen), null);
    assert.equal(asks({ balanceMicros: 4 }, [], seen), null, 'less at stake than agreed to');
    assert.equal(asks({ balanceMicros: 6 }, topup, seen)?.balanceMicros, 6);
    const another = [...topup, { invoiceId: 'inv_2', creditKey: KEY_A }];
    assert.deepEqual(asks({ balanceMicros: 5 }, another, seen)?.pendingIds, ['inv_1', 'inv_2']);
    assert.ok(asks({ balanceMicros: 5, lastSyncedAt: null as unknown as number }, topup, seen));
    assert.ok(asks({ creditKey: `pine_${'c'.repeat(64)}`, balanceMicros: 5 }, [], seen), 'another key is in use');
  });

  it('asks when the saved top-ups could not be read, once (review round 1: Neon F1, Carbon F2)', () => {
    const unread = asks({}, null, null);
    assert.equal(unread?.pendingIds, null);
    assert.equal(asks({}, null, unread), null);
  });

  it('never for the same key, or with no key', () => {
    assert.equal(replacementRiskToConfirm(wallet, KEY_A, topup, null), null);
    assert.equal(replacementRiskToConfirm({ ...wallet, creditKey: null }, KEY_B, topup, null), null);
  });

  it('the warning names the balance and the pending top-up (review round 1: Carbon F6)', () => {
    const risk = { creditKey: KEY_A, balanceMicros: 5_000_000, unchecked: false, pendingIds: ['inv_1'] };
    assert.match(keyReplacementMessage(risk), /\$5\.00 in credits.*still being confirmed/);
    assert.doesNotMatch(keyReplacementMessage({ ...risk, pendingIds: [] }), /being confirmed/);
    assert.match(keyReplacementMessage({ ...risk, pendingIds: null }), /couldn't check for a top-up/);
    assert.match(keyReplacementMessage({ ...risk, balanceMicros: 0, unchecked: true }), /hasn't checked/);
  });
});

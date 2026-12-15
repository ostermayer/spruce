import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  NO_TOUCH,
  TAP_SLOP,
  TapSlopState,
  TouchPoint,
  touchMoved,
  touchStarted,
} from '../../components/tapSlop';

const finger = (identifier: number, pageX: number, pageY: number): TouchPoint => ({
  identifier,
  pageX,
  pageY,
});

/** One finger lands on an empty screen: every active touch is a changed touch. */
const land = (state: TapSlopState, touch: TouchPoint) =>
  touchStarted(state, { touches: [touch], changedTouches: [touch] });

const move = (state: TapSlopState, ...touches: TouchPoint[]) =>
  touchMoved(state, { touches, changedTouches: touches });

describe('swipe row tap slop: a touch that travels is never a tap', () => {
  it('uses the same 10 pt slop as React Native long press', () => {
    assert.equal(TAP_SLOP, 10);
  });

  it('records where the finger lands and starts as a tap', () => {
    const state = land(NO_TOUCH, finger(0, 120, 340));
    assert.equal(state.isDrag, false);
    assert.deepEqual(state.origins.get(0), finger(0, 120, 340));
  });

  it('keeps a wobble within the slop a tap, up to exactly 10 pt', () => {
    let state = land(NO_TOUCH, finger(0, 300, 500));
    state = move(state, finger(0, 306, 505));
    state = move(state, finger(0, 310, 500));
    state = move(state, finger(0, 300, 490));
    assert.equal(state.isDrag, false);
  });

  it('makes a move beyond the slop a drag, in any direction', () => {
    assert.equal(move(land(NO_TOUCH, finger(0, 300, 500)), finger(0, 311, 500)).isDrag, true);
    assert.equal(move(land(NO_TOUCH, finger(0, 300, 500)), finger(0, 300, 519)).isDrag, true);
    // 8 right and 7 down is 10.6 pt away, though neither axis passes 10.
    assert.equal(move(land(NO_TOUCH, finger(0, 300, 500)), finger(0, 308, 507)).isDrag, true);
  });

  it('stays a drag when the finger comes back: the failed-pan wobble right, then far left', () => {
    let state = land(NO_TOUCH, finger(0, 300, 500));
    state = move(state, finger(0, 314, 500));
    assert.equal(state.isDrag, true);
    state = move(state, finger(0, 302, 500));
    state = move(state, finger(0, 200, 500));
    assert.equal(state.isDrag, true);
  });

  it('measures a second finger from where it lands, without resetting the first', () => {
    const first = finger(0, 100, 100);
    let state = land(NO_TOUCH, first);
    state = move(state, finger(0, 108, 100));
    const second = finger(1, 200, 200);
    state = touchStarted(state, { touches: [finger(0, 108, 100), second], changedTouches: [second] });
    assert.equal(state.isDrag, false);
    assert.deepEqual(state.origins.get(0), first);
    assert.deepEqual(state.origins.get(1), second);

    state = move(state, finger(0, 108, 100), finger(1, 205, 200));
    assert.equal(state.isDrag, false);
    // The first finger is now 12 pt from where it landed.
    assert.equal(move(state, finger(0, 112, 100), finger(1, 205, 200)).isDrag, true);
    // The second finger is 15 pt from where it landed.
    assert.equal(move(state, finger(0, 108, 100), finger(1, 215, 200)).isDrag, true);
  });

  it('gives a reused touch identifier the new finger’s landing point', () => {
    let state = land(NO_TOUCH, finger(0, 100, 100));
    const second = finger(1, 200, 200);
    state = touchStarted(state, { touches: [finger(0, 100, 100), second], changedTouches: [second] });
    // The first finger lifts; a third finger lands far away and reuses identifier 0.
    const third = finger(0, 30, 600);
    state = touchStarted(state, { touches: [second, third], changedTouches: [third] });
    assert.deepEqual(state.origins.get(0), third);
    assert.equal(move(state, second, finger(0, 33, 600)).isDrag, false);
  });

  it('measures a finger whose landing it missed from where it first sees it', () => {
    let state = land(NO_TOUCH, finger(0, 100, 100));
    state = move(state, finger(0, 100, 100), finger(1, 250, 250));
    assert.deepEqual(state.origins.get(1), finger(1, 250, 250));
    assert.equal(move(state, finger(0, 100, 100), finger(1, 255, 250)).isDrag, false);
    assert.equal(move(state, finger(0, 100, 100), finger(1, 261, 250)).isDrag, true);
  });

  it('starts a new touch afresh after a drag', () => {
    let state = land(NO_TOUCH, finger(0, 300, 500));
    state = move(state, finger(0, 200, 500));
    assert.equal(state.isDrag, true);

    state = land(state, finger(0, 50, 60));
    assert.equal(state.isDrag, false);
    assert.deepEqual([...state.origins.keys()], [0]);
    assert.deepEqual(state.origins.get(0), finger(0, 50, 60));
    assert.equal(move(state, finger(0, 55, 60)).isDrag, false);
  });

  it('returns the same state when nothing changes, so moves do not allocate', () => {
    const state = land(NO_TOUCH, finger(0, 300, 500));
    assert.equal(move(state, finger(0, 303, 500)), state);
    const dragged = move(state, finger(0, 330, 500));
    assert.equal(move(dragged, finger(0, 340, 500)), dragged);
  });
});

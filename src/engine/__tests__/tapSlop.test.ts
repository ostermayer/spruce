import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  NO_TOUCH,
  TAP_SLOP,
  TapSlopState,
  TouchPoint,
  createTapSlopHandlers,
  touchEnded,
  touchMoved,
  touchStarted,
} from '../../components/tapSlop';

/** View tags: the row's pressable, a button inside the row, and a view outside the row. */
const ROW = 7;
const ROW_BUTTON = 8;
const ELSEWHERE = 99;
const ROW_TARGETS = new Set([ROW, ROW_BUTTON]);

const finger = (identifier: number, pageX: number, pageY: number, target = ROW): TouchPoint => ({
  identifier,
  pageX,
  pageY,
  target,
});

/**
 * One guarded row on a screen, fed the way React Native 0.88 feeds the guard: touch events
 * only for fingers that landed in the row, move negotiation only when one of those fingers
 * moves, and `touches` always lists every finger on the screen.
 */
function createScreen() {
  const guard = createTapSlopHandlers();
  const onScreen = new Map<number, TouchPoint>();
  const inRow = (touch: TouchPoint) => touch.target !== undefined && ROW_TARGETS.has(touch.target);
  const eventFor = (changed: TouchPoint) => ({
    nativeEvent: { touches: [...onScreen.values()], changedTouches: [changed] },
  });
  return {
    land(touch: TouchPoint) {
      onScreen.set(touch.identifier, touch);
      if (inRow(touch)) guard.onTouchStartCapture(eventFor(touch));
    },
    /** True when the guard claims the touch, which ends the row's press. */
    move(identifier: number, pageX: number, pageY: number): boolean {
      const touch = { ...onScreen.get(identifier)!, pageX, pageY };
      onScreen.set(identifier, touch);
      return inRow(touch) && guard.onMoveShouldSetResponderCapture(eventFor(touch));
    },
    /** `endLost`: the end never reaches the guard, as when the touched view unmounts. */
    lift(identifier: number, { endLost = false } = {}) {
      const touch = onScreen.get(identifier)!;
      onScreen.delete(identifier);
      if (inRow(touch) && !endLost) guard.onTouchEndCapture(eventFor(touch));
    },
  };
}

type Screen = ReturnType<typeof createScreen>;

/** Moves a finger through the points. True when the guard claimed the touch at any of them. */
const travel = (screen: Screen, identifier: number, ...points: [number, number][]) =>
  points.map(([x, y]) => screen.move(identifier, x, y)).some(Boolean);

/** A finger lands at the point, wobbles a little, and lifts. True when the guard claimed it. */
function tap(screen: Screen, touch: TouchPoint, wobble = 2): boolean {
  screen.land(touch);
  const { identifier: id, pageX: x, pageY: y } = touch;
  const claimed = travel(screen, id, [x + wobble, y], [x, y + wobble], [x, y]);
  screen.lift(id);
  return claimed;
}

describe('swipe row tap slop: a touch that travels is never a tap', () => {
  it('uses the same 10 pt slop as React Native long press', () => {
    assert.equal(TAP_SLOP, 10);
  });

  it('claims the failed-pan swipe (12 pt right, then 100 pt left) before the finger lifts', () => {
    const screen = createScreen();
    screen.land(finger(0, 300, 500));
    assert.equal(travel(screen, 0, [306, 500]), false);
    assert.equal(travel(screen, 0, [312, 500]), true);
    // Coming back inside the slop does not make it a tap again.
    assert.equal(travel(screen, 0, [302, 500], [250, 500], [200, 500]), true);
  });

  it('never claims a plain tap, a 6 pt wobble, or a wobble of exactly 10 pt', () => {
    assert.equal(tap(createScreen(), finger(0, 300, 500), 0), false);
    assert.equal(tap(createScreen(), finger(0, 300, 500), 6), false);
    assert.equal(tap(createScreen(), finger(0, 300, 500), TAP_SLOP), false);
  });

  it('claims travel beyond the slop in any direction', () => {
    const claims = (x: number, y: number) => {
      const screen = createScreen();
      screen.land(finger(0, 300, 500));
      return travel(screen, 0, [x, y]);
    };
    assert.equal(claims(289, 500), true);
    assert.equal(claims(300, 519), true);
    // 8 right and 7 down is 10.6 pt away, though neither axis passes 10.
    assert.equal(claims(308, 507), true);
  });

  it('starts each tap afresh after a drag, while another finger rests elsewhere', () => {
    const screen = createScreen();
    screen.land(finger(0, 300, 500));
    assert.equal(travel(screen, 0, [350, 500]), true);
    screen.lift(0);
    screen.land(finger(1, 40, 760, ELSEWHERE));
    assert.equal(tap(screen, finger(2, 200, 480)), false);
    assert.equal(travel(screen, 1, [42, 761]), false);
  });

  it('starts each tap afresh after a drag whose end was lost, while another finger rests elsewhere', () => {
    const screen = createScreen();
    screen.land(finger(0, 300, 500));
    assert.equal(travel(screen, 0, [350, 500]), true);
    screen.lift(0, { endLost: true });
    screen.land(finger(1, 40, 760, ELSEWHERE));
    assert.equal(tap(screen, finger(2, 200, 480)), false);
  });

  it('starts afresh when a new finger reuses the identifier of a drag whose end was lost', () => {
    const screen = createScreen();
    screen.land(finger(0, 300, 500));
    assert.equal(travel(screen, 0, [350, 500]), true);
    screen.lift(0, { endLost: true });
    screen.land(finger(1, 40, 760, ELSEWHERE));
    assert.equal(tap(screen, finger(0, 120, 480)), false);
  });

  it('does not measure a finger elsewhere that reuses the identifier of a lost tap', () => {
    const screen = createScreen();
    screen.land(finger(0, 360, 500, ROW_BUTTON));
    screen.lift(0, { endLost: true });
    // Identifier 0 now belongs to a finger resting on another view, 260 pt from the button.
    screen.land(finger(0, 100, 760, ELSEWHERE));
    screen.land(finger(1, 200, 480));
    assert.equal(travel(screen, 1, [201, 480], [200, 481]), false);
    assert.equal(travel(screen, 0, [102, 761]), false);
    assert.equal(travel(screen, 1, [200, 480]), false);
  });

  it('ignores a finger elsewhere that moves 50 pt while the row’s finger stays still', () => {
    const screen = createScreen();
    screen.land(finger(0, 200, 480));
    screen.land(finger(1, 40, 760, ELSEWHERE));
    assert.equal(travel(screen, 0, [201, 480]), false);
    assert.equal(travel(screen, 1, [90, 760]), false);
    assert.equal(travel(screen, 0, [200, 481], [200, 480]), false);
  });

  it('measures a second finger that lands in the row from its own landing', () => {
    const screen = createScreen();
    screen.land(finger(0, 100, 500));
    assert.equal(travel(screen, 0, [108, 500]), false);
    screen.land(finger(1, 360, 520, ROW_BUTTON));
    assert.equal(travel(screen, 1, [365, 520]), false);
    // The second finger is now 15 pt from where it landed.
    assert.equal(travel(screen, 1, [375, 520]), true);
  });

  it('measures the first finger from its own landing across a second finger’s landing', () => {
    const screen = createScreen();
    screen.land(finger(0, 100, 500));
    assert.equal(travel(screen, 0, [108, 500]), false);
    screen.land(finger(1, 360, 520, ROW_BUTTON));
    // 12 pt from where it landed, though only 4 pt from where it was when the second landed.
    assert.equal(travel(screen, 0, [112, 500]), true);
  });

  it('keeps a drag a drag when another finger lands while the dragging finger is still down', () => {
    const screen = createScreen();
    screen.land(finger(0, 100, 500));
    assert.equal(travel(screen, 0, [140, 500], [102, 500]), true);
    screen.land(finger(1, 360, 520, ROW_BUTTON));
    assert.equal(travel(screen, 1, [361, 520]), true);
  });

  it('only ever claims on a move, and always yields the touch', () => {
    const handlers = createTapSlopHandlers();
    assert.deepEqual(Object.keys(handlers).sort(), [
      'onMoveShouldSetResponderCapture',
      'onResponderTerminationRequest',
      'onTouchCancelCapture',
      'onTouchEndCapture',
      'onTouchStartCapture',
    ]);
    assert.equal(handlers.onResponderTerminationRequest(), true);
  });
});

describe('swipe row tap slop: state', () => {
  const event = (touches: TouchPoint[], changedTouches: TouchPoint[]) => ({ touches, changedTouches });
  const landAlone = (state: TapSlopState, touch: TouchPoint) =>
    touchStarted(state, event([touch], [touch]));

  it('forgets each finger as it lifts, and the gesture with the last one', () => {
    const first = finger(0, 100, 500);
    const second = finger(1, 300, 500);
    let state = landAlone(NO_TOUCH, first);
    state = touchStarted(state, event([first, second], [second]));
    state = touchMoved(state, event([finger(0, 150, 500), second], [finger(0, 150, 500)]));
    assert.equal(state.isDrag, true);

    state = touchEnded(state, event([second], [finger(0, 150, 500)]));
    assert.deepEqual([...state.origins.keys()], [1]);
    assert.equal(state.isDrag, true);
    assert.equal(touchEnded(state, event([], [second])), NO_TOUCH);
  });

  it('copies a landing point, so a reused native event object cannot move it', () => {
    const touch = { identifier: 0, pageX: 120, pageY: 340, target: ROW };
    const state = landAlone(NO_TOUCH, touch);
    touch.pageX = 400;
    assert.deepEqual(state.origins.get(0), finger(0, 120, 340));
  });

  it('returns the same state when nothing changes, so moves do not allocate', () => {
    const state = landAlone(NO_TOUCH, finger(0, 300, 500));
    const still = finger(0, 303, 500);
    assert.equal(touchMoved(state, event([still], [still])), state);
    const far = finger(0, 330, 500);
    const dragged = touchMoved(state, event([far], [far]));
    assert.equal(touchMoved(dragged, event([finger(0, 340, 500)], [])), dragged);
    assert.equal(touchEnded(state, event([], [finger(5, 0, 0)])), state);
  });
});

describe('swipe row tap slop: wiring (a source check, because the row imports native modules)', () => {
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  /** The file without its comments, so a commented-out guard does not count. */
  const read = (file: string) =>
    fs.readFileSync(path.join(repoRoot, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
      // Whole-line comments too, so a guard commented out with // never counts.
      .replace(/^\s*\/\/.*$/gm, '');

  /** For each place the text occurs, whether it sits inside a `<TapSlopGuard>` element. */
  function guardedAt(src: string, text: string): boolean[] {
    const guarded: boolean[] = [];
    for (let at = src.indexOf(text); at >= 0; at = src.indexOf(text, at + text.length)) {
      const open = src.lastIndexOf('<TapSlopGuard', at);
      guarded.push(open >= 0 && src.indexOf('</TapSlopGuard>', open) > at);
    }
    return guarded;
  }

  it('renders the content of swipeable and non-swipeable rows only inside the guard', () => {
    const src = read('src/components/SwipeToDeleteRow.tsx');
    assert.deepEqual(guardedAt(src, '{children}'), [true]);
    assert.deepEqual(guardedAt(src, '{rest.children}'), [true]);
    // An open row's close overlay stays outside the guard, so any touch may close the row.
    assert.deepEqual(guardedAt(src, 'accessibilityLabel="Close swipe actions"'), [false]);
  });

  it('guards the red action, so a touch that lands on it and travels never deletes', () => {
    const src = read('src/components/SwipeToDeleteRow.tsx');
    assert.deepEqual(guardedAt(src, 'onPress={() => triggerAction(true)}'), [true]);
  });

  it('binds the tested handlers to the guard view', () => {
    const src = read('src/components/TapSlopGuard.tsx');
    assert.ok(src.includes('useState(createTapSlopHandlers)'));
    assert.ok(src.includes('<View style={style} {...handlers}>{children}</View>'));
  });
});

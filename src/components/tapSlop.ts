/**
 * Tells a tap from a drag on a swipe row. Zero React Native imports, so it runs in Node tests.
 *
 * RNGH's pan cancels the row's press when it activates. When the pan fails instead (the
 * finger first wobbles right, or drifts past the vertical limit while the list stays put),
 * the press stays alive, and React Native still fires `onPress` on release however far the
 * finger travelled inside the row. `TapSlopGuard` claims the touch as soon as this says it
 * is a drag, so the press ends without firing.
 */

/** Finger travel, in points, past which a touch is a drag. React Native's long press uses the same. */
export const TAP_SLOP = 10;

export interface TouchPoint {
  readonly identifier: number;
  readonly pageX: number;
  readonly pageY: number;
}

/** The parts of a React Native touch event this reads. */
export interface TouchSnapshot {
  /** Every finger on the screen. */
  readonly touches: readonly TouchPoint[];
  /** The fingers this event is about: on a start, the ones that just landed. */
  readonly changedTouches: readonly TouchPoint[];
}

export interface TapSlopState {
  /** Where each finger of the current gesture landed, by touch identifier. */
  readonly origins: ReadonlyMap<number, TouchPoint>;
  /** Set once any finger leaves its slop. Only a new gesture clears it. */
  readonly isDrag: boolean;
}

export const NO_TOUCH: TapSlopState = { origins: new Map(), isDrag: false };

/**
 * Fingers landed. When they are the only fingers down, a new gesture starts afresh;
 * otherwise each new finger gets its own origin and the others keep theirs.
 */
export function touchStarted(state: TapSlopState, event: TouchSnapshot): TapSlopState {
  const isNewGesture = event.touches.length <= event.changedTouches.length;
  const base = isNewGesture ? NO_TOUCH : state;
  const origins = new Map(base.origins);
  for (const touch of event.changedTouches) {
    origins.set(touch.identifier, pointOf(touch));
  }
  return { origins, isDrag: base.isDrag };
}

/** Fingers moved. The gesture becomes a drag, for good, once any finger leaves its slop. */
export function touchMoved(state: TapSlopState, event: TouchSnapshot): TapSlopState {
  if (state.isDrag) return state;
  const next = withFirstSightings(state, event.touches);
  const isDrag = event.touches.some((touch) => {
    const origin = next.origins.get(touch.identifier);
    return origin !== undefined && isBeyondSlop(origin, touch);
  });
  return isDrag ? { ...next, isDrag } : next;
}

/** A finger whose landing was missed is measured from where it is first seen. */
function withFirstSightings(state: TapSlopState, touches: readonly TouchPoint[]): TapSlopState {
  const unseen = touches.filter((touch) => !state.origins.has(touch.identifier));
  if (unseen.length === 0) return state;
  const origins = new Map(state.origins);
  for (const touch of unseen) {
    origins.set(touch.identifier, pointOf(touch));
  }
  return { ...state, origins };
}

function isBeyondSlop(origin: TouchPoint, touch: TouchPoint): boolean {
  return Math.hypot(touch.pageX - origin.pageX, touch.pageY - origin.pageY) > TAP_SLOP;
}

/** Copies the fields, so a reused native event object cannot move a stored origin. */
function pointOf(touch: TouchPoint): TouchPoint {
  return { identifier: touch.identifier, pageX: touch.pageX, pageY: touch.pageY };
}

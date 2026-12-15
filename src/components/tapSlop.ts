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
  /** The view the finger landed on. React Native keeps it for the finger's whole life. */
  readonly target?: number;
}

/** The parts of a React Native touch event this reads. */
export interface TouchSnapshot {
  /** Every finger on the screen. On an end, without the fingers that just lifted. */
  readonly touches: readonly TouchPoint[];
  /** The fingers this event is about: on a start, the ones that just landed. */
  readonly changedTouches: readonly TouchPoint[];
}

export interface TapSlopState {
  /** Where each of the row's own fingers landed, by touch identifier. */
  readonly origins: ReadonlyMap<number, TouchPoint>;
  /** Set once one of the row's fingers leaves its slop. Cleared when the gesture ends. */
  readonly isDrag: boolean;
}

export const NO_TOUCH: TapSlopState = { origins: new Map(), isDrag: false };

/**
 * Fingers landed on the row. The gesture's earlier fingers that are still down keep their
 * origins and its drag state. When none is left, this is a new gesture: an end event can be
 * lost (its view unmounted), so a stale drag must never outlive the fingers that made it.
 */
export function touchStarted(state: TapSlopState, event: TouchSnapshot): TapSlopState {
  const origins = originsStillDown(state.origins, event);
  const isDrag = origins.size > 0 && state.isDrag;
  for (const touch of event.changedTouches) {
    origins.set(touch.identifier, pointOf(touch));
  }
  return { origins, isDrag };
}

/**
 * Fingers moved. The gesture becomes a drag once one of the row's own fingers leaves its
 * slop. A finger the row never saw land belongs to another view and is not measured.
 */
export function touchMoved(state: TapSlopState, event: TouchSnapshot): TapSlopState {
  if (state.isDrag) return state;
  const isDrag = event.touches.some((touch) => {
    const origin = originOf(state.origins, touch);
    return origin !== undefined && isBeyondSlop(origin, touch);
  });
  return isDrag ? { ...state, isDrag } : state;
}

/** Fingers lifted or were cancelled. When the last of the row's fingers is gone, the gesture ends. */
export function touchEnded(state: TapSlopState, event: TouchSnapshot): TapSlopState {
  const origins = new Map(state.origins);
  for (const touch of event.changedTouches) {
    origins.delete(touch.identifier);
  }
  if (origins.size === state.origins.size) return state;
  return origins.size === 0 ? NO_TOUCH : { origins, isDrag: state.isDrag };
}

/** The touch event fields the handlers read, so they bind to a React Native view as they are. */
export interface TouchEventLike {
  readonly nativeEvent: TouchSnapshot;
}

/** The touch and responder props `TapSlopGuard` puts on its view. */
export interface TapSlopHandlers {
  readonly onTouchStartCapture: (event: TouchEventLike) => void;
  readonly onTouchEndCapture: (event: TouchEventLike) => void;
  readonly onTouchCancelCapture: (event: TouchEventLike) => void;
  readonly onMoveShouldSetResponderCapture: (event: TouchEventLike) => boolean;
  readonly onResponderTerminationRequest: () => boolean;
}

/**
 * One row's handlers over its own touch state.
 *
 * Landings and lifts come from the touch events, which React Native sends up the touched
 * view's own ancestors whoever holds the responder. The responder negotiation reaches the
 * row only when no view holds the responder or the holder is inside the row, so it would
 * miss a finger that lands on the row while another row holds a press.
 *
 * The only claim is on a move, once the touch is a drag: taps, long presses and VoiceOver
 * reach the pressable as before. There is no `onResponderGrant`, so native gestures are
 * never blocked, and the guard gives the touch up to the list's scroll and RNGH's pan.
 */
export function createTapSlopHandlers(): TapSlopHandlers {
  let state = NO_TOUCH;
  const forgetLifted = ({ nativeEvent }: TouchEventLike) => {
    state = touchEnded(state, nativeEvent);
  };
  return {
    onTouchStartCapture: ({ nativeEvent }) => {
      state = touchStarted(state, nativeEvent);
    },
    onTouchEndCapture: forgetLifted,
    onTouchCancelCapture: forgetLifted,
    onMoveShouldSetResponderCapture: ({ nativeEvent }) => {
      state = touchMoved(state, nativeEvent);
      return state.isDrag;
    },
    onResponderTerminationRequest: () => true,
  };
}

/** Origins of fingers still down that did not just land: a landing finger is new, whatever its identifier. */
function originsStillDown(
  origins: ReadonlyMap<number, TouchPoint>,
  event: TouchSnapshot
): Map<number, TouchPoint> {
  const landed = new Set(event.changedTouches.map((touch) => touch.identifier));
  const stillDown = new Map<number, TouchPoint>();
  for (const touch of event.touches) {
    const origin = originOf(origins, touch);
    if (origin !== undefined && !landed.has(touch.identifier)) {
      stillDown.set(touch.identifier, origin);
    }
  }
  return stillDown;
}

/**
 * The row's origin for this finger. A lost end lets a later finger elsewhere reuse the
 * identifier; it landed on another view, so it is not the finger the origin belongs to.
 */
function originOf(
  origins: ReadonlyMap<number, TouchPoint>,
  touch: TouchPoint
): TouchPoint | undefined {
  const origin = origins.get(touch.identifier);
  return origin?.target === touch.target ? origin : undefined;
}

function isBeyondSlop(origin: TouchPoint, touch: TouchPoint): boolean {
  return Math.hypot(touch.pageX - origin.pageX, touch.pageY - origin.pageY) > TAP_SLOP;
}

/** Copies the fields, so a reused native event object cannot move a stored origin. */
function pointOf(touch: TouchPoint): TouchPoint {
  return {
    identifier: touch.identifier,
    pageX: touch.pageX,
    pageY: touch.pageY,
    target: touch.target,
  };
}

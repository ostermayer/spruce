import React, { useMemo, useRef } from 'react';
import { type GestureResponderEvent, View } from 'react-native';
import { NO_TOUCH, touchMoved, touchStarted } from './tapSlop';

/**
 * Wraps a swipe row's content so a touch that travels beyond the tap slop never counts as a
 * tap. Once the finger leaves the slop, this view takes the responder in the capture phase,
 * so the pressable inside gets `onResponderTerminate` and its `onPress` never fires.
 *
 * It only ends presses. It never claims a touch as the touch starts, so taps, long presses
 * and VoiceOver activation reach the pressable as before. It has no `onResponderGrant`, so it
 * never blocks native gestures, and it gives the touch up to anyone who asks: RNGH's pan and
 * the list's scroll still take over.
 */
export function TapSlopGuard({ children }: { children: React.ReactNode }) {
  const slopRef = useRef(NO_TOUCH);
  const responderHandlers = useMemo(
    () => ({
      onStartShouldSetResponderCapture: (event: GestureResponderEvent) => {
        slopRef.current = touchStarted(slopRef.current, event.nativeEvent);
        return false;
      },
      onMoveShouldSetResponderCapture: (event: GestureResponderEvent) => {
        slopRef.current = touchMoved(slopRef.current, event.nativeEvent);
        return slopRef.current.isDrag;
      },
      onResponderTerminationRequest: () => true,
    }),
    []
  );
  return <View {...responderHandlers}>{children}</View>;
}

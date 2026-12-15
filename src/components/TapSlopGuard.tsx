import React, { useState } from 'react';
import { type StyleProp, View, type ViewStyle } from 'react-native';
import { createTapSlopHandlers } from './tapSlop';

interface TapSlopGuardProps {
  /** Layout for the guard's view, where its parent lays out the wrapped content. */
  style?: StyleProp<ViewStyle>;
  children: React.ReactNode;
}

/**
 * Wraps a swipe row's content so a touch that travels beyond the tap slop never counts as a
 * tap. Once one of the row's fingers leaves the slop, this view takes the responder in the
 * capture phase, so the pressable inside gets `onResponderTerminate` and its `onPress` never
 * fires. The rules live in `createTapSlopHandlers` (`tapSlop.ts`), which Node tests drive.
 */
export function TapSlopGuard({ style, children }: TapSlopGuardProps) {
  // Created once per mounted row: the handlers' closure holds this row's touch state.
  const [handlers] = useState(createTapSlopHandlers);
  return <View style={style} {...handlers}>{children}</View>;
}

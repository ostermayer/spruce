import React, { useState } from 'react';
import { View } from 'react-native';
import { createTapSlopHandlers } from './tapSlop';

/**
 * Wraps a swipe row's content so a touch that travels beyond the tap slop never counts as a
 * tap. Once one of the row's fingers leaves the slop, this view takes the responder in the
 * capture phase, so the pressable inside gets `onResponderTerminate` and its `onPress` never
 * fires. The rules live in `createTapSlopHandlers` (`tapSlop.ts`), which Node tests drive.
 */
export function TapSlopGuard({ children }: { children: React.ReactNode }) {
  // Created once per mounted row: the handlers' closure holds this row's touch state.
  const [handlers] = useState(createTapSlopHandlers);
  return <View {...handlers}>{children}</View>;
}

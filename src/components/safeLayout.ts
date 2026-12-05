import { useMemo } from 'react';
import type { StyleProp, ViewStyle } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { horizontalSafePadding, type HorizontalPadding, READABLE_COLUMN } from './layoutMath';

/**
 * Side padding that keeps content out from under iPhone Duo's side camera and vertical status
 * bar. Put it on the outermost container that has a background but no side padding of its own,
 * so the background still reaches the window edge. Re-renders when the window's insets change.
 */
export function useHorizontalSafeArea(basePadding = 0): HorizontalPadding {
  const { left, right } = useSafeAreaInsets();
  return useMemo(
    () => horizontalSafePadding({ left, right }, basePadding),
    [left, right, basePadding]
  );
}

/**
 * Content container style for a text-heavy screen: a centered column of readable width, clear of
 * the side insets. Use as (part of) a ScrollView's or FlatList's `contentContainerStyle`.
 */
export function useReadableContentStyle(): StyleProp<ViewStyle> {
  const sidePadding = useHorizontalSafeArea();
  return useMemo(() => [READABLE_COLUMN, sidePadding], [sidePadding]);
}

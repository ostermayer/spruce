import { useCallback, useEffect, useLayoutEffect, useRef, type ComponentRef, type RefObject } from 'react';
import type { LayoutChangeEvent, ScrollView } from 'react-native';
import { useMotionPreferences } from './useMotionPreferences';

/** The current line's place: this share of the visible height from the top (the upper third). */
const CURRENT_LINE_SHARE = 0.25;

export type ScrollViewRef = RefObject<ComponentRef<typeof ScrollView> | null>;

/**
 * Keeps one row of a list inside a taller ScrollView in view while `autoScroll` is on. Rows
 * report their place within the list, the list its place within the ScrollView.
 */
export function useTranscriptScroll(
  scrollRef: ScrollViewRef,
  activeIndex: number,
  autoScroll: boolean,
  reduceMotion: ReturnType<typeof useMotionPreferences>['reduceMotion']
) {
  const rowYRef = useRef(new Map<number, number>());
  const listYRef = useRef(0);
  const viewHeightRef = useRef(0);
  const wantedRowRef = useRef(-1);
  // Smooth only once the phone said that motion is welcome.
  const animated = reduceMotion === false;

  const scrollToRow = useCallback(
    (row: number, smooth: boolean) => {
      const rowY = rowYRef.current.get(row);
      if (rowY === undefined) return;
      const y = listYRef.current + rowY - viewHeightRef.current * CURRENT_LINE_SHARE;
      scrollRef.current?.scrollTo({ y: Math.max(0, y), animated: smooth });
    },
    [scrollRef]
  );

  // Before the rows report their layout: a row placed by this commit then finds its wish.
  useLayoutEffect(() => {
    wantedRowRef.current = autoScroll ? activeIndex : -1;
  }, [autoScroll, activeIndex]);

  useEffect(() => {
    if (autoScroll) scrollToRow(activeIndex, animated);
  }, [autoScroll, activeIndex, animated, scrollToRow]);

  /** A layout change moved the line away: put it back at once. */
  const restore = useCallback(() => scrollToRow(wantedRowRef.current, false), [scrollToRow]);

  const onRowLayout = useCallback(
    (row: number, y: number) => {
      rowYRef.current.set(row, y);
      if (row === wantedRowRef.current) restore();
    },
    [restore]
  );
  const onListLayout = useCallback(
    (event: LayoutChangeEvent) => {
      listYRef.current = event.nativeEvent.layout.y;
      restore();
    },
    [restore]
  );
  const onViewLayout = useCallback(
    (event: LayoutChangeEvent) => {
      viewHeightRef.current = event.nativeEvent.layout.height;
      restore();
    },
    [restore]
  );

  const goToRow = useCallback((row: number) => scrollToRow(row, animated), [scrollToRow, animated]);

  return { onRowLayout, onListLayout, onViewLayout, scrollToRow: goToRow };
}

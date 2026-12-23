import React, { useEffect, useState } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { usePineStore } from '../store/usePineStore';

/** A start or stall shorter than this shows no spinner, so ordinary starts never flash one. */
export const LOADING_INDICATOR_DELAY_MS = 300;
/** `ActivityIndicator` size="small" on iOS, which ignores a numeric size. */
const SMALL_SPINNER_SIZE = 20;

/** Whether to show that the current episode is loading. Position ticks never re-render the caller. */
export function usePlaybackLoading(watching: boolean): boolean {
  const isBuffering = usePineStore((s) => watching && s.playback.isBuffering);
  const [isDelayOver, setIsDelayOver] = useState(false);
  useEffect(() => {
    if (!isBuffering) return;
    const timer = setTimeout(() => setIsDelayOver(true), LOADING_INDICATOR_DELAY_MS);
    return () => {
      clearTimeout(timer);
      setIsDelayOver(false);
    };
  }, [isBuffering]);
  return isBuffering && isDelayOver;
}

/** A spinner in the box of the icon it replaces, so nothing around it moves. */
export function PlaybackLoadingIndicator({ size, color }: { size: number; color: string }) {
  const scale = Math.min(1, size / SMALL_SPINNER_SIZE);
  return (
    <View style={[styles.box, { width: size, height: size }]}>
      <ActivityIndicator size="small" color={color} style={{ transform: [{ scale }] }} />
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    alignItems: 'center',
    justifyContent: 'center',
  },
});

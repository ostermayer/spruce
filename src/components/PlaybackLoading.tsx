import React, { useEffect, useState } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { usePineStore } from '../store/usePineStore';

/** A wait for sound shorter than this shows no spinner, so ordinary starts never flash one. */
export const LOADING_INDICATOR_DELAY_MS = 300;
/** `ActivityIndicator` size="small" on iOS, which ignores a numeric size. */
const SMALL_SPINNER_SIZE = 20;

/**
 * Whether to show that this episode, the current one, waits for its sound (audio only). Position
 * ticks never re-render the caller. The delay belongs to one episode, so the next starts its own.
 */
export function usePlaybackLoading(episodeId: string | undefined): boolean {
  const waitingId = usePineStore(({ playback }) =>
    episodeId !== undefined &&
    playback.currentEpisodeId === episodeId &&
    playback.activeMediaType === 'audio' &&
    playback.awaitingSoundEpisodeId === episodeId
      ? episodeId
      : null
  );
  const [delayOverFor, setDelayOverFor] = useState<string | null>(null);
  useEffect(() => {
    if (waitingId === null) return;
    const timer = setTimeout(() => setDelayOverFor(waitingId), LOADING_INDICATOR_DELAY_MS);
    return () => {
      clearTimeout(timer);
      setDelayOverFor(null);
    };
  }, [waitingId]);
  return waitingId !== null && delayOverFor === waitingId;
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

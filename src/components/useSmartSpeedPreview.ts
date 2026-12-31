import { useCallback, useEffect, useState } from 'react';
import { AudioPlayer, createAudioPlayer } from 'expo-audio';
import { File, Paths } from 'expo-file-system';
import { audioController } from '../engine/playback/audioController';
import { usePineStore } from '../store/usePineStore';
import {
  buildSmartSpeedPreviewTimeline,
  expectedPreviewWavBytes,
  previewCacheKey,
  SmartSpeedPreviewMode,
  synthesizeSmartSpeedPreviewWav,
} from '../engine/playback/smartSpeedPreview';

interface PreviewState {
  playingMode: SmartSpeedPreviewMode | null;
  error: string | null;
}

type Listener = () => void;

// Single app-wide preview owner so Settings and Player sheets never compete over audio.
let state: PreviewState = { playingMode: null, error: null };
let activePlayer: AudioPlayer | null = null;
let statusSub: { remove: () => void } | null = null;
let storeUnsub: (() => void) | null = null;
let finishTimer: ReturnType<typeof setTimeout> | null = null;
let pausedEpisodeId: string | null = null;
let runId = 0;
const listeners = new Set<Listener>();

function emit(next: PreviewState): void {
  state = next;
  for (const listener of listeners) listener();
}

function releasePlayerOnly(): void {
  if (finishTimer !== null) {
    clearTimeout(finishTimer);
    finishTimer = null;
  }
  try {
    storeUnsub?.();
  } catch {
    // ignore teardown errors
  }
  storeUnsub = null;
  try {
    statusSub?.remove();
  } catch {
    // ignore teardown errors
  }
  statusSub = null;
  try {
    activePlayer?.pause();
    activePlayer?.remove();
  } catch {
    // ignore teardown errors
  }
  activePlayer = null;
}

function resumePausedPodcastIfNeeded(): void {
  const epId = pausedEpisodeId;
  pausedEpisodeId = null;
  if (!epId) return;
  const store = usePineStore.getState();
  if (store.playback.currentEpisodeId === epId && !store.playback.isPlaying) {
    store.togglePlayPause().catch(() => {});
  }
}

export function stopSmartSpeedPreview(options?: { resumePodcast?: boolean }): void {
  const shouldResume = options?.resumePodcast ?? true;
  const wasActive =
    state.playingMode !== null || activePlayer !== null || pausedEpisodeId !== null;
  runId += 1;
  releasePlayerOnly();
  if (state.playingMode !== null || state.error !== null) {
    emit({ playingMode: null, error: null });
  }
  if (shouldResume && wasActive) {
    resumePausedPodcastIfNeeded();
  } else {
    pausedEpisodeId = null;
  }
}

async function getPreviewWavUri(
  mode: SmartSpeedPreviewMode,
  baseRate = 1.0
): Promise<string> {
  const expectedBytes = expectedPreviewWavBytes(mode, baseRate);
  const cacheKey = previewCacheKey(mode, baseRate);
  const file = new File(Paths.cache, `smart-speed-preview-${cacheKey}.wav`);
  if (file.exists && file.size === expectedBytes) {
    return file.uri;
  }
  const wav = synthesizeSmartSpeedPreviewWav(mode, baseRate);
  const tmp = new File(
    Paths.cache,
    `smart-speed-preview-${cacheKey}.${Date.now()}-${runId}.tmp`
  );
  try {
    await tmp.write(wav);
    if (file.exists) {
      try {
        file.delete();
      } catch {
        // ignore stale file delete error before move
      }
    }
    tmp.move(file);
  } catch (err) {
    try {
      if (tmp.exists) tmp.delete();
    } catch {
      // ignore temp cleanup error
    }
    // A concurrent preview call for the same mode may have finished populating the cache.
    if (file.exists && file.size === expectedBytes) {
      return file.uri;
    }
    throw err;
  }
  return file.uri;
}

async function toggleSmartSpeedPreview(
  mode: SmartSpeedPreviewMode,
  baseRate = 1.0
): Promise<void> {
  if (state.playingMode === mode) {
    stopSmartSpeedPreview();
    return;
  }

  const myRun = ++runId;
  releasePlayerOnly();

  emit({ playingMode: mode, error: null });

  try {
    const store = usePineStore.getState();
    if (store.playback.isPlaying && store.playback.currentEpisodeId) {
      pausedEpisodeId = store.playback.currentEpisodeId;
      await Promise.resolve(store.pausePlayback());
      if (runId !== myRun) return;
    }

    // Reuse audioController's canonical session config so background playback stays enabled.
    await audioController.ensureAudioMode();
    if (runId !== myRun) return;

    const uri = await getPreviewWavUri(mode, baseRate);
    if (runId !== myRun) return;

    // If external playback (CarPlay, lock screen) resumed while preparing, cancel immediately.
    if (usePineStore.getState().playback.isPlaying) {
      pausedEpisodeId = null;
      emit({ playingMode: null, error: null });
      return;
    }

    const player = createAudioPlayer(uri);
    activePlayer = player;

    // Cancel immediately if CarPlay / lock screen starts podcast playback during the clip.
    storeUnsub = usePineStore.subscribe((next) => {
      if (next.playback.isPlaying && runId === myRun) {
        stopSmartSpeedPreview({ resumePodcast: false });
      }
    });

    const finish = () => {
      if (runId !== myRun) return;
      runId += 1;
      releasePlayerOnly();
      emit({ playingMode: null, error: null });
      resumePausedPodcastIfNeeded();
    };

    statusSub = player.addListener('playbackStatusUpdate', (status) => {
      if (status.didJustFinish) finish();
    });

    const timeline = buildSmartSpeedPreviewTimeline(mode, baseRate);
    finishTimer = setTimeout(finish, timeline.totalDurationMs + 900);

    player.play();
  } catch {
    if (runId === myRun) {
      releasePlayerOnly();
      emit({ playingMode: null, error: 'Could not play audio example.' });
      resumePausedPodcastIfNeeded();
    }
  }
}

/**
 * React hook subscribing to the shared Smart Speed audio preview controller.
 */
export function useSmartSpeedPreview() {
  const [snapshot, setSnapshot] = useState<PreviewState>(state);

  useEffect(() => {
    const sync = () => setSnapshot(state);
    listeners.add(sync);
    sync();
    return () => {
      listeners.delete(sync);
      if (listeners.size === 0) {
        stopSmartSpeedPreview();
      }
    };
  }, []);

  const togglePreview = useCallback((mode: SmartSpeedPreviewMode, baseRate = 1.0) => {
    toggleSmartSpeedPreview(mode, baseRate).catch(() => {});
  }, []);

  const stopPreview = useCallback(() => {
    stopSmartSpeedPreview();
  }, []);

  return {
    playingMode: snapshot.playingMode,
    previewError: snapshot.error,
    togglePreview,
    stopPreview,
  };
}

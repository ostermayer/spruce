/**
 * Display rules shared by the player and episode screens.
 */

/**
 * The loaded file's duration is the truth for seeking. Feed durations are often rounded or
 * stale, so they are only a fallback until the player reports a duration.
 */
export function resolveScrubberDurationMs(
  playbackDurationMs: number,
  feedDurationMs: number
): number {
  if (playbackDurationMs > 0) return playbackDurationMs;
  return Math.max(0, feedDurationMs);
}

/**
 * Plain-text transcripts (and JSON segments without times) parse to cues that all start at 0.
 * Those must render as text: a tap would otherwise seek to the start of the episode.
 */
export function isUntimedTranscript(cues: readonly { startMs: number }[]): boolean {
  return cues.length > 0 && cues.every((cue) => cue.startMs === 0);
}


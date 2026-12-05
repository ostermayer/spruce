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

/** The audio player's artwork size on every phone; the iPhone look stays fixed at this. */
export const PHONE_ARTWORK_SIZE = 262;
const MAX_ARTWORK_SIZE = 720;
const ARTWORK_STAGE_FILL = 0.8;
// Height of what can sit under the artwork: the video switch, chapter pill and gesture hint.
const ARTWORK_CAPTION_RESERVE = 120;
// Narrower than any iPad's player stage, wider than any phone held upright.
const LARGE_STAGE_MIN_WIDTH = 600;

/**
 * Artwork size for the player's Artwork tab. On a tablet the phone size sits small in a large
 * empty stage, so there it fills 80% of the stage's shorter side (less the room the pills and
 * hint below it need), up to a cap.
 */
export function playerArtworkSize(stageWidth: number, stageHeight: number): number {
  if (stageWidth < LARGE_STAGE_MIN_WIDTH) return PHONE_ARTWORK_SIZE;
  const shorterSide = Math.min(stageWidth, stageHeight - ARTWORK_CAPTION_RESERVE);
  const fitted = Math.round(shorterSide * ARTWORK_STAGE_FILL);
  return Math.max(PHONE_ARTWORK_SIZE, Math.min(MAX_ARTWORK_SIZE, fitted));
}

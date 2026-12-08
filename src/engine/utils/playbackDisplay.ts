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

/** The audio player's artwork size on every phone whose stage has room; the iPhone look. */
export const PHONE_ARTWORK_SIZE = 262;
/** A short or narrow stage shrinks the artwork to fit, but no further: the stage clips the rest. */
export const MIN_ARTWORK_SIZE = 120;
/** The player's artwork stage padding on each side (`styles.artworkStage` in `player.tsx`). */
export const ARTWORK_STAGE_PADDING_X = 22;
const MAX_ARTWORK_SIZE = 720;
const ARTWORK_STAGE_FILL = 0.8;
// Height of what can sit under the artwork on a tablet: the video switch, chapter pill and hint.
const ARTWORK_CAPTION_RESERVE = 120;
// Narrower than any iPad's player stage, wider than any phone held upright.
const LARGE_STAGE_MIN_WIDTH = 600;

/**
 * On a tablet the phone size sits small in a large empty stage, so there it fills 80% of the
 * stage's shorter side (less the room the pills and hint below it need), up to a cap.
 */
function preferredArtworkSize(stageWidth: number, stageHeight: number): number {
  if (stageWidth < LARGE_STAGE_MIN_WIDTH) return PHONE_ARTWORK_SIZE;
  const shorterSide = Math.min(stageWidth, stageHeight - ARTWORK_CAPTION_RESERVE);
  const fitted = Math.round(shorterSide * ARTWORK_STAGE_FILL);
  return Math.max(PHONE_ARTWORK_SIZE, Math.min(MAX_ARTWORK_SIZE, fitted));
}

/**
 * Artwork size for the player's Artwork tab: the preferred size, shrunk on a short stage
 * (iPhone Duo's outer display, iPhone SE) to the room above `captionHeight`, the measured
 * height of the pills and hint under it, so it never spreads over the tab strip, and on a
 * narrow one (Split View, Slide Over) to the width inside the stage's padding. Wherever the
 * stage has room, which is every regular iPhone, the size is exactly as before.
 */
export function playerArtworkSize(stageWidth: number, stageHeight: number, captionHeight: number): number {
  // Not measured yet: the phone size until the first layout.
  if (stageWidth <= 0 || stageHeight <= 0) return PHONE_ARTWORK_SIZE;
  const roomAbove = Math.floor(stageHeight - Math.max(0, captionHeight));
  const roomAcross = Math.floor(stageWidth - 2 * ARTWORK_STAGE_PADDING_X);
  const room = Math.min(roomAbove, roomAcross);
  return Math.max(MIN_ARTWORK_SIZE, Math.min(preferredArtworkSize(stageWidth, stageHeight), room));
}

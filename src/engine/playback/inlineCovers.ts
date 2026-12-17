/**
 * Covers over the player screen that its own sheet state cannot see: a picker another sheet
 * opens, the share sheet, a system dialog. While any is up, a YouTube video playing inline
 * pauses (YouTube's terms: nothing may cover its player, and it never plays unseen).
 * Zero React Native / Expo imports so the rule stays unit-testable in Node.
 */

type Listener = () => void;

/** The covers up now: each a token, so a clear takes all down and a late release takes none. */
const live = new Set<symbol>();
const listeners = new Set<Listener>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** Marks a cover as up; the returned release takes it down (once). */
export function coverInlinePlayer(): () => void {
  const token = Symbol('cover');
  live.add(token);
  notify();
  return () => {
    if (live.delete(token)) notify();
  };
}

export function inlineCoverCount(): number {
  return live.size;
}

/**
 * Takes every cover down: the app went to the background (Android drops a dialog shown then
 * without telling it) or the player went away. No video plays inline across either.
 */
export function clearInlineCovers(): void {
  if (live.size === 0) return;
  live.clear();
  notify();
}

export function subscribeInlineCovers(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Runs `work` (the share sheet, say) with the player covered until it settles. */
export async function whileCoveringPlayer<T>(work: () => Promise<T>): Promise<T> {
  const release = coverInlinePlayer();
  try {
    return await work();
  } finally {
    release();
  }
}

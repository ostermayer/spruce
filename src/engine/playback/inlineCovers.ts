/**
 * Covers over the player screen that its own sheet state cannot see: a picker another sheet
 * opens, the share sheet, a system dialog. While any is up, a YouTube video playing inline
 * pauses (YouTube's terms: nothing may cover its player, and it never plays unseen).
 * Zero React Native / Expo imports so the rule stays unit-testable in Node.
 */

type Listener = () => void;

let count = 0;
const listeners = new Set<Listener>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** Marks a cover as up; the returned release takes it down (once). */
export function coverInlinePlayer(): () => void {
  count += 1;
  notify();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    count -= 1;
    notify();
  };
}

export function inlineCoverCount(): number {
  return count;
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

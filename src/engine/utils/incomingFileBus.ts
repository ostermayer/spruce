/**
 * Lightweight deduplicated queue for incoming native URLs (`file://`, `content://`, `pine://`).
 * Bridges Expo Router's `+native-intent.tsx` and `Linking` into `RootLayout` so cold-start
 * and warm "Open In / Send to Application" events from Downcast or Files are never dropped
 * before store initialization and never handled twice.
 */

type UrlListener = (url: string) => void;

const recentHandled = new Map<string, number>();
const pendingUrls: string[] = [];
let activeListener: UrlListener | null = null;

const FILE_DEDUPE_WINDOW_MS = 30_000;
const ACTION_DEDUPE_WINDOW_MS = 1_200;

function getDedupeWindowMs(url: string): number {
  return /^(spruce|spruce-sync|pine|pine-sync):\/\//i.test(url.trim())
    ? ACTION_DEDUPE_WINDOW_MS
    : FILE_DEDUPE_WINDOW_MS;
}

export function enqueueIncomingUrl(url: string): void {
  if (!url) return;
  const now = Date.now();
  const windowMs = getDedupeWindowMs(url);

  // Prune old entries
  for (const [k, ts] of recentHandled.entries()) {
    if (now - ts > getDedupeWindowMs(k)) {
      recentHandled.delete(k);
    }
  }

  const lastTs = recentHandled.get(url);
  if (lastTs !== undefined && now - lastTs < windowMs) {
    return;
  }
  recentHandled.set(url, now);

  if (activeListener) {
    activeListener(url);
  } else {
    pendingUrls.push(url);
  }
}

export function registerIncomingUrlListener(listener: UrlListener): () => void {
  activeListener = listener;
  while (pendingUrls.length > 0) {
    const next = pendingUrls.shift();
    if (next) {
      listener(next);
    }
  }
  return () => {
    if (activeListener === listener) {
      activeListener = null;
    }
  };
}

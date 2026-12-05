/**
 * Lightweight deduplicated queue for incoming native URLs (`file://`, `content://`, `pine://`).
 * Bridges Expo Router's `+native-intent.tsx` and `Linking` into `RootLayout` so cold-start
 * and warm "Open In / Send to Application" events from Downcast or Files are never dropped
 * before store initialization and never handled twice.
 */

type UrlListener = (url: string) => void;

const FILE_DEDUPE_WINDOW_MS = 30_000;
const ACTION_DEDUPE_WINDOW_MS = 1_200;

function getDedupeWindowMs(url: string): number {
  return /^(spruce|spruce-sync|pine|pine-sync):\/\//i.test(url.trim())
    ? ACTION_DEDUPE_WINDOW_MS
    : FILE_DEDUPE_WINDOW_MS;
}

export interface IncomingUrlBus {
  enqueue: (url: string) => void;
  /**
   * Delivers the cold-start URL from `Linking.getInitialURL()`. Native intent usually delivered
   * the same URL at launch, and store init can outlast the action dedupe window, so the launch
   * URL is accepted at most once and only when no other path delivered it first.
   */
  enqueueInitial: (url: string | null) => void;
  register: (listener: UrlListener) => () => void;
}

export function createIncomingUrlBus(now: () => number = Date.now): IncomingUrlBus {
  const recentHandled = new Map<string, number>();
  const pendingUrls: string[] = [];
  const urlsSeenBeforeInitial = new Set<string>();
  let initialUrlConsumed = false;
  let activeListener: UrlListener | null = null;

  const pruneExpired = (nowMs: number) => {
    for (const [url, ts] of recentHandled.entries()) {
      if (nowMs - ts > getDedupeWindowMs(url)) recentHandled.delete(url);
    }
  };

  const enqueue = (url: string) => {
    if (!url) return;
    if (!initialUrlConsumed) urlsSeenBeforeInitial.add(url);
    const nowMs = now();
    pruneExpired(nowMs);

    const lastTs = recentHandled.get(url);
    if (lastTs !== undefined && nowMs - lastTs < getDedupeWindowMs(url)) return;
    recentHandled.set(url, nowMs);

    if (activeListener) activeListener(url);
    else pendingUrls.push(url);
  };

  const enqueueInitial = (url: string | null) => {
    if (initialUrlConsumed) return;
    initialUrlConsumed = true;
    const alreadyDelivered = url !== null && urlsSeenBeforeInitial.has(url);
    urlsSeenBeforeInitial.clear();
    if (url && !alreadyDelivered) enqueue(url);
  };

  const register = (listener: UrlListener) => {
    activeListener = listener;
    while (pendingUrls.length > 0) {
      const next = pendingUrls.shift();
      if (next) listener(next);
    }
    return () => {
      if (activeListener === listener) activeListener = null;
    };
  };

  return { enqueue, enqueueInitial, register };
}

const appUrlBus = createIncomingUrlBus();

export const enqueueIncomingUrl = appUrlBus.enqueue;
export const enqueueInitialIncomingUrl = appUrlBus.enqueueInitial;
export const registerIncomingUrlListener = appUrlBus.register;

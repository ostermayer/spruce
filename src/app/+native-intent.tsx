import { enqueueIncomingUrl } from '../engine/utils/incomingFileBus';

const CUSTOM_ACTION_HOSTS = new Set([
  'now-playing',
  'player',
  'play',
  'pause',
  'next',
  'previous',
  'set-speed',
  'skip-back',
  'skip-forward',
  'slow-down',
  'speed-up',
  'play-playlist',
  'play-podcast',
  'subscribe',
  'open-episode',
  'pair',
]);

/**
 * Intercepts incoming iOS/Android document URLs (`file://`, `content://` — e.g. Downcast
 * "Send to Application" OPML exports, backups, or audio/video files) and custom `pine://`
 * action URLs before Expo Router tries to match them against screen routes.
 */
export function redirectSystemPath({
  path,
  initial,
}: {
  path: string;
  initial: boolean;
}): string | null {
  try {
    if (!path) return initial ? '/' : null;

    if (path.startsWith('file://') || path.startsWith('content://')) {
      enqueueIncomingUrl(path);
      return initial ? '/' : null;
    }

    // Directory previews are internal navigation. A system URL must never fetch a feed.
    const route = decodeURIComponent(path.split(/[?#]/, 1)[0]).replace(/^(spruce|pine):/i, '');
    if (/^\/+show\/preview\/?$/i.test(route)) return initial ? '/' : null;

    if (/^(spruce|pine):\/\//i.test(path)) {
      const parsed = new URL(path);
      if (CUSTOM_ACTION_HOSTS.has(parsed.hostname.toLowerCase())) {
        enqueueIncomingUrl(path);
        return initial ? '/' : null;
      }
    }

    return path;
  } catch {
    return initial ? '/' : null;
  }
}

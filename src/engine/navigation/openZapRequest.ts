/**
 * The one Zap request an `open-episode ... &zap=1` link may make, held in memory only.
 * A route URL anyone can craft (`spruce:///player?zap=1`) never opens the Zap sheet: the
 * player opens it only for a request this module armed after the link's episode started,
 * once, for that episode, while fresh.
 * Zero React Native / Expo imports so the rules stay unit-testable in Node.
 */

/** Long enough for the player to mount after the link's play; short enough to never surprise. */
export const OPEN_ZAP_REQUEST_TTL_MS = 60_000;

interface ArmedZapRequest {
  requestId: string;
  episodeId: string;
  expiresAt: number;
}

let armed: ArmedZapRequest | null = null;
let armedCount = 0;

/** Arms the Zap sheet for `episodeId` and returns the id the player route must carry. */
export function armOpenZapRequest(episodeId: string, now = Date.now()): string {
  armedCount += 1;
  // The random part keeps a crafted URL from naming the request by its count alone.
  const requestId = `${armedCount}-${Math.random().toString(36).slice(2, 10)}`;
  armed = { requestId, episodeId, expiresAt: now + OPEN_ZAP_REQUEST_TTL_MS };
  return requestId;
}

/**
 * True once for the armed request while `episodeId` plays it and it is fresh; that uses it up.
 * Another episode leaves it armed, as the player may still be switching to the link's episode.
 */
export function takeOpenZapRequest(
  requestId: string | undefined,
  episodeId: string,
  now = Date.now()
): boolean {
  if (!armed || !requestId || armed.requestId !== requestId) return false;
  if (now > armed.expiresAt) {
    armed = null;
    return false;
  }
  if (armed.episodeId !== episodeId) return false;
  armed = null;
  return true;
}

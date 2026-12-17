/**
 * The feed addresses Podcast Index lists, as this device last heard (ADR-047). A subscriber
 * feed is never listed in a public directory, so a feed that only a token-shaped path segment
 * makes private (`classifyFeedShape`) is public at a listed address. `classifyFeedPrivacy`
 * reads this set, so every rule built on it (Notes and Archive keys, free ad times, Watch
 * Video, share links, directory lookups) gives the same answer for a feed.
 *
 * The set is filled from saved answers at launch and replaced after each check
 * (`feedListingService.ts`); `onListedFeedsChange` tells the store, so screens update.
 * Zero React Native / Expo imports so the rules stay testable in Node.
 */

const WEB_ADDRESS_RE = /^(https?):\/\/([^/?#\s]*)([^?#\s]*)(\?[^#\s]*)?$/i;
const ASCII_HOST_RE = /^[a-z0-9.-]+$/;
const PORT_RE = /^\d{1,5}$/;
const DEFAULT_PORT: Readonly<Record<string, number>> = { http: 80, https: 443 };
const MAX_PORT = 65_535;
// Characters `new URL` rewrites or refuses in a path or query; an address holding one is not listable.
const REWRITTEN_CHAR_RE = /[\\"<>`{}|^\u0000-\u001f\u007f]/;
const DOT_SEGMENT_RE = /^(?:\.|%2e){1,2}$/i;
const NON_ASCII_RE = /[^\u0000-\u007f]+/g;
const TRAILING_SLASHES = /\/+$/;

let listedAddresses: ReadonlySet<string> = new Set();
let changeListener: ((addresses: ReadonlySet<string>) => void) | null = null;

/** The host and port as `new URL` keeps them, or '' when they are not plain ASCII and a valid port. */
function listingHost(scheme: string, hostPort: string): string {
  const colon = hostPort.lastIndexOf(':');
  const host = (colon === -1 ? hostPort : hostPort.slice(0, colon)).toLowerCase();
  if (!host || !ASCII_HOST_RE.test(host)) return '';
  if (colon === -1) return host;
  const portText = hostPort.slice(colon + 1);
  if (portText === '') return host;
  if (!PORT_RE.test(portText)) return '';
  const port = Number(portText);
  if (port > MAX_PORT) return '';
  return port === DEFAULT_PORT[scheme] ? host : `${host}:${port}`;
}

/** Non-ASCII text percent-encoded as UTF-8, as `new URL` does; null for a lone surrogate. */
function encodeNonAscii(text: string): string | null {
  try {
    return text.replace(NON_ASCII_RE, (run) => encodeURIComponent(run));
  } catch {
    return null;
  }
}

/**
 * The address a listing names, the same on the server (`listingAddress`, with the same test
 * rows): the address as `new URL` would spell it (scheme and host lowercased, a default port and
 * the fragment dropped, non-ASCII text as UTF-8 escapes, `'` in the query as `%27`), without
 * trailing path slashes. The login, the path and the query otherwise stay as given: a secret
 * there makes another address, never a listed one. '' when no listing can make it public: a dot
 * segment (`new URL` would resolve it away and could hide a token), a non-ASCII host, a character
 * `new URL` would rewrite, a bad port, anything that is not an http(s) address.
 */
export function listedFeedAddress(feedUrl: string): string {
  const match = WEB_ADDRESS_RE.exec(feedUrl.trim().split('#')[0]);
  if (!match) return '';
  const [, rawScheme, authority, rawPath, rawQuery = ''] = match;
  const scheme = rawScheme.toLowerCase();
  const hostStart = authority.lastIndexOf('@') + 1;
  const host = listingHost(scheme, authority.slice(hostStart));
  if (!host) return '';
  if (REWRITTEN_CHAR_RE.test(rawPath) || REWRITTEN_CHAR_RE.test(rawQuery)) return '';
  if (rawPath.split('/').some((segment) => DOT_SEGMENT_RE.test(segment))) return '';
  const path = encodeNonAscii(rawPath);
  const query = encodeNonAscii(rawQuery);
  if (path === null || query === null) return '';
  const login = authority.slice(0, hostStart);
  return `${scheme}://${login}${host}${path.replace(TRAILING_SLASHES, '')}${query.replace(/'/g, '%27')}`;
}

/** Replaces the listed addresses (each in its `listedFeedAddress` form); the listener hears a change. */
export function setListedFeedAddresses(addresses: Iterable<string>): void {
  const next = new Set(addresses);
  const same = next.size === listedAddresses.size && [...next].every((address) => listedAddresses.has(address));
  if (same) return;
  listedAddresses = next;
  changeListener?.(next);
}

/** Whether Podcast Index lists a feed at this exact address. */
export function isListedFeedAddress(feedUrl: string): boolean {
  if (listedAddresses.size === 0) return false;
  const address = listedFeedAddress(feedUrl);
  return address !== '' && listedAddresses.has(address);
}

/** The one listener (the store) told when the listed set changes; null to stop. */
export function onListedFeedsChange(listener: ((addresses: ReadonlySet<string>) => void) | null): void {
  changeListener = listener;
}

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

// A web address as given: scheme, authority, path, optional query; no spaces or controls.
const LISTING_URL_RE = /^(https?):\/\/([^/?#\s]*)([^?#\s]*)(\?[^#\s]*)?$/i;
const DEFAULT_PORT: Readonly<Record<string, string>> = { http: ':80', https: ':443' };
const TRAILING_SLASHES = /\/+$/;

let listedAddresses: ReadonlySet<string> = new Set();
let changeListener: ((addresses: ReadonlySet<string>) => void) | null = null;

/**
 * The address a listing names, the same on the server (`listingAddress`): scheme and host
 * lowercased, a default port, the fragment and trailing path slashes dropped. The login, the
 * path (dot segments and escapes included) and the query stay exactly as given: a secret there
 * makes another address, never a listed one. '' for anything that is not a web address.
 */
export function listedFeedAddress(feedUrl: string): string {
  const match = LISTING_URL_RE.exec(feedUrl.trim().split('#')[0]);
  if (!match) return '';
  const [, rawScheme, authority, rawPath, query = ''] = match;
  const scheme = rawScheme.toLowerCase();
  const hostStart = authority.lastIndexOf('@') + 1;
  let host = authority.slice(hostStart).toLowerCase();
  const defaultPort = DEFAULT_PORT[scheme];
  if (host.endsWith(defaultPort)) host = host.slice(0, -defaultPort.length);
  if (!host) return '';
  return `${scheme}://${authority.slice(0, hostStart)}${host}${rawPath.replace(TRAILING_SLASHES, '')}${query}`;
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

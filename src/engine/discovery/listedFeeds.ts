/**
 * The feed addresses Podcast Index lists, as this device last heard (ADR-047). A subscriber
 * feed is never listed in a public directory, so a feed that only a token-shaped path segment
 * makes private (`classifyFeedShape`) is public at a listed address. `classifyFeedPrivacy`
 * reads this set, so every rule built on it (Notes and Archive keys, free ad times, Watch
 * Video, share links, directory lookups) gives the same answer for a feed.
 *
 * The set is filled from saved answers at launch and replaced after each check
 * (`feedListingService.ts`). Zero React Native / Expo imports so the rules stay testable in Node.
 */

import { canonicalizeUrlWithoutQuery } from '../utils/canonicalUrl';

const WEB_URL_RE = /^https?:\/\//i;

let listedAddresses: ReadonlySet<string> = new Set();

/**
 * The address a listing names: the canonical form an episode key hashes and the server checks
 * (scheme and host lowercased; login, query, fragment and trailing slashes dropped), or '' for
 * an address that is not a web one.
 */
export function listedFeedAddress(feedUrl: string): string {
  const address = canonicalizeUrlWithoutQuery(feedUrl, true);
  return WEB_URL_RE.test(address) ? address : '';
}

/** Replaces the listed addresses (each in its `listedFeedAddress` form). */
export function setListedFeedAddresses(addresses: Iterable<string>): void {
  listedAddresses = new Set(addresses);
}

/** Whether Podcast Index lists a feed at this exact address. */
export function isListedFeedAddress(feedUrl: string): boolean {
  if (listedAddresses.size === 0) return false;
  const address = listedFeedAddress(feedUrl);
  return address !== '' && listedAddresses.has(address);
}

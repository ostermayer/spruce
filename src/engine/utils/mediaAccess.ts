/**
 * Whether an address or an identifier carries a listener's access: a membership host, a
 * `/private/` path, Spruce's own Notes API, a signed or token query, a login, or a host off the
 * public internet. Such a value never leaves the device: not in a Share Link, not in a Watch
 * Video request. Read as a server reads it: the path and the query keys decoded (`%72` is
 * `r`). A path that does not decode is refused, as no one can say what a server makes of it.
 * Zero React Native / Expo imports.
 */

import { decodeHtmlEntities } from './formatters';
import { isPublicHostname } from './publicHost';

const PRIVATE_MEDIA_HOSTS = ['patreon.com', 'memberful.com', 'supercast.com', 'supportingcast.fm'];
/** Query keys that carry a subscriber's access (signed CDN links, tokens), read decoded. */
const ACCESS_QUERY_KEYS = new Set([
  'token', 'auth', 'secret', 'key', 'pass', 'password', 'apikey', 'api_key', 'sig',
  'signature', 'hmac', 'hash', 'expires', 'access_token', 'jwt', 'session', 'credential',
  'x-amz-signature', 'x-amz-credential', 'x-amz-security-token', 'x-goog-signature',
  'x-goog-credential', 'policy', 'key-pair-id',
]);
const PRIVATE_PATH_SEGMENT = 'private';
const SPRUCE_HOST = 'spruceapp.fm';
/** Spruce's own Notes and Archive addresses (an Archive copy's audio). */
const SPRUCE_NOTES_API_PATH = '/api/notes/';
const WEB_URL_PREFIX = /^https?:\/\//i;

const isOnDomain = (host: string, domain: string): boolean =>
  host === domain || host.endsWith(`.${domain}`);

/** The path as a server reads it, lowercased; null when it does not decode. */
function decodedLowerPath(pathname: string): string | null {
  try {
    return decodeURIComponent(pathname).toLowerCase();
  } catch {
    return null;
  }
}

/** True when a query string (with or without its `?`) names a token or signature key. */
function hasAccessQueryKey(query: string): boolean {
  return [...new URLSearchParams(query).keys()].some((key) =>
    ACCESS_QUERY_KEYS.has(key.trim().toLowerCase())
  );
}

/** True when a parsed web address carries access, or is not on the public internet. */
export function revealsMediaAccess(parsed: URL): boolean {
  if (parsed.username || parsed.password) return true;
  // The shared rule refuses a trailing dot, so `patreon.com.` never passes as another host.
  if (!isPublicHostname(parsed.hostname)) return true;
  const host = parsed.hostname.toLowerCase();
  if (PRIVATE_MEDIA_HOSTS.some((domain) => isOnDomain(host, domain))) return true;
  const path = decodedLowerPath(parsed.pathname);
  if (path === null) return true;
  if (path.split('/').includes(PRIVATE_PATH_SEGMENT)) return true;
  if (isOnDomain(host, SPRUCE_HOST) && path.startsWith(SPRUCE_NOTES_API_PATH)) return true;
  return hasAccessQueryKey(parsed.search);
}

/** True for an http(s) address that names public media with no access in it. */
export function isPublicWebMediaUrl(raw: string | undefined): boolean {
  const trimmed = raw?.trim() ?? '';
  if (!WEB_URL_PREFIX.test(trimmed)) return false;
  try {
    return !revealsMediaAccess(new URL(trimmed));
  } catch {
    return false;
  }
}

/**
 * True when an identifier (an episode GUID) carries a token: a query with a token key, or a
 * web address with a login. A GUID Spruce took from an item's link can be such an address.
 * Its host is not judged: a feed's own GUID often names an old or local site.
 */
export function identifierCarriesToken(id: string): boolean {
  const trimmed = id.trim();
  // A feed that escapes its link twice keeps `&amp;token=` in the text: read it as a browser would.
  const decoded = decodeHtmlEntities(trimmed);
  if (decoded !== trimmed && identifierCarriesToken(decoded)) return true;
  const queryStart = trimmed.indexOf('?');
  if (queryStart !== -1 && hasAccessQueryKey(trimmed.slice(queryStart + 1).split('#')[0])) {
    return true;
  }
  if (!WEB_URL_PREFIX.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return Boolean(parsed.username || parsed.password);
  } catch {
    return false;
  }
}

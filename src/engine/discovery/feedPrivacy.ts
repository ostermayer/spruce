/**
 * Decides whether a feed URL may leave the device, for example in a directory lookup.
 *
 * Subscriber feeds hide their access in many places: saved or embedded credentials, a
 * membership host, a `/private/` path, a UUID or random path segment, or a query key. Any
 * of these makes a feed private. The rules fail closed: a URL they cannot read is private,
 * and only a short allowlist of query keys counts as harmless.
 *
 * One sign is often public: many hosts give every show a token-shaped id (Flightcast,
 * Amperwave, Megaphone). A feed that only such a path segment makes private is public where
 * Podcast Index lists it at that exact address (ADR-047, `listedFeeds.ts`).
 *
 * Any module that guards a feed URL shares these rules; `classifyFeedShape` reads the address
 * alone, `classifyFeedPrivacy` adds the listings.
 */

import { isListedFeedAddress } from './listedFeeds';

/** The rule that made a feed private. */
export type FeedPrivacyReason =
  | 'credentials'
  | 'not-web-url'
  | 'private-host'
  | 'private-path'
  | 'path-token'
  | 'query';

/** Per-show auth settings; either one means the feed needs a login. */
export interface FeedAuthSettings {
  username?: string;
  hasPassword?: boolean;
}

/** A host whose path ids name public shows, optionally only under one first path segment. */
interface PublicPathIdHost {
  domain: string;
  firstSegment?: string;
}

interface WebUrlParts {
  userinfo: string;
  host: string;
  segments: string[];
  query: [string, string][];
}

// Membership platforms that serve only subscriber feeds.
const PRIVATE_FEED_HOSTS = ['patreon.com', 'memberful.com', 'supercast.com', 'supportingcast.fm'];
const PRIVATE_PATH_SEGMENT = 'private';
// Hosts whose public feed paths carry UUIDs or long hex ids, which the path-token rule would
// flag. Only the path rule is waived; credentials, `private` segments and queries still count.
// Hosts whose public ids are short slugs or numbers (Megaphone, Libsyn, Buzzsprout...) never
// trip the rule, so listing them would only add risk.
const PUBLIC_PATH_ID_HOSTS: PublicPathIdHost[] = [
  // www.omnycontent.com/d/playlist/<org uuid>/<show uuid>/<playlist uuid>/podcast.rss
  { domain: 'omnycontent.com' },
  // feeds.redcircle.com/<show uuid>
  { domain: 'feeds.redcircle.com' },
  // feeds.acast.com/public/shows/<24-hex show id>
  { domain: 'feeds.acast.com', firstSegment: 'public' },
];
// Keys that only shape a public feed. Any other key may carry an access token.
const HARMLESS_QUERY_KEYS = new Set([
  'format',
  'type',
  'feed',
  'lang',
  'language',
  'limit',
  'page',
  'sort',
  'order',
  'output',
]);
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const HEX_TOKEN_PATTERN = /^[0-9a-f]{16,}$/i;
// Show ids stay short (Megaphone `GLT1412515089`); random access tokens run longer.
const MIXED_TOKEN_MIN_LENGTH = 20;
const ALPHANUMERIC_RUN = /[a-z0-9]+/gi;
// Read by pattern, not `URL`: React Native's URL polyfill neither validates nor lowercases,
// and these rules must give the same answer on device and in tests.
const WEB_URL_PATTERN =
  /^https?:\/\/(?:([^/?#@]*)@)?([^/?#:@\s]+)(?::\d+)?([^?#]*)(?:\?([^#]*))?(?:#.*)?$/i;

function splitQueryPair(pair: string): [string, string] {
  const equals = pair.indexOf('=');
  return equals < 0 ? [pair, ''] : [pair.slice(0, equals), pair.slice(equals + 1)];
}

function parseWebUrl(url: string): WebUrlParts | null {
  const match = WEB_URL_PATTERN.exec(url.trim());
  if (!match) return null;
  const [, userinfo = '', host, path, query = ''] = match;
  return {
    userinfo,
    // A server reads `example.com.` as `example.com` and `%70rivate` as `private`; so must we.
    host: host.toLowerCase().replace(/\.+$/, ''),
    segments: path.split('/').filter(Boolean).map(safeDecodePathSegment),
    query: query.split('&').filter(Boolean).map(splitQueryPair),
  };
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text.replace(/\+/g, ' '));
  } catch {
    return text;
  }
}

/** Path segments keep `+` literal; only query strings use it for a space. */
function safeDecodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function isTokenRun(run: string): boolean {
  if (HEX_TOKEN_PATTERN.test(run)) return true;
  return run.length >= MIXED_TOKEN_MIN_LENGTH && /[a-z]/i.test(run) && /\d/.test(run);
}

/** True for a UUID, a long hex string or a long letters-and-digits run: the shapes of secrets. */
function looksLikeToken(text: string): boolean {
  return UUID_PATTERN.test(text) || (text.match(ALPHANUMERIC_RUN) ?? []).some(isTokenRun);
}

function isOnDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

function isPrivateFeedHost(host: string): boolean {
  return PRIVATE_FEED_HOSTS.some((domain) => isOnDomain(host, domain));
}

function hasPublicPathIds({ host, segments }: WebUrlParts): boolean {
  return PUBLIC_PATH_ID_HOSTS.some(
    ({ domain, firstSegment }) =>
      isOnDomain(host, domain) && (!firstSegment || segments[0] === firstSegment)
  );
}

function queryPairRevealsAccess([key, value]: [string, string]): boolean {
  return !HARMLESS_QUERY_KEYS.has(safeDecode(key).toLowerCase()) || looksLikeToken(safeDecode(value));
}

/** Why a feed is private; with `readListings`, a token path at a listed address is no reason. */
/** How a token-shaped path is read: as a secret, by the listed set, or as listed (a pinned key). */
type TokenPathRule = 'shape' | 'listings' | 'listed';

function classify(feedUrl: string, settings: FeedAuthSettings | undefined, rule: TokenPathRule): FeedPrivacyReason | null {
  if (settings?.username?.trim() || settings?.hasPassword) return 'credentials';
  const url = parseWebUrl(feedUrl);
  if (!url) return 'not-web-url';
  if (url.userinfo) return 'credentials';
  if (isPrivateFeedHost(url.host)) return 'private-host';
  if (url.segments.some((segment) => segment.toLowerCase() === PRIVATE_PATH_SEGMENT)) {
    return 'private-path';
  }
  // Before the path: a query that may carry access is final, listed or not (as on the server).
  if (url.query.some(queryPairRevealsAccess)) return 'query';
  const tokenPath = !hasPublicPathIds(url) && url.segments.some(looksLikeToken);
  const listed = rule === 'listed' || (rule === 'listings' && isListedFeedAddress(feedUrl));
  if (tokenPath && !listed) return 'path-token';
  return null;
}

/**
 * Why a feed's address and settings alone make it private, or null; listings aside. `path-token`
 * means the token-shaped path is its only private sign, the one a listing can clear.
 */
export function classifyFeedShape(feedUrl: string, settings?: FeedAuthSettings): FeedPrivacyReason | null {
  return classify(feedUrl, settings, 'shape');
}

/**
 * Why a feed is private, or null when its URL is safe to send to public directories: the shape
 * rule, except that a token-shaped path is no secret where Podcast Index lists the feed at this
 * exact address. Its other signs (a login, a query, a membership host, a `private` segment)
 * stay, listed or not. `tokenPathListed` reads the path as listed whatever the set says now: a
 * note keyed while its feed was listed keeps that key (ADR-047).
 */
export function classifyFeedPrivacy(
  feedUrl: string,
  settings?: FeedAuthSettings,
  options: { tokenPathListed?: boolean } = {}
): FeedPrivacyReason | null {
  return classify(feedUrl, settings, options.tokenPathListed ? 'listed' : 'listings');
}

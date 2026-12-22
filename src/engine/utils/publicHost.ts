/**
 * Whether a URL's host names a public internet site, so an address may leave the device
 * (a Share Link, an open-episode link, a server request, a Lightning address lookup).
 * The rule between the markers is the server's and the clip page's
 * (`website/clip/clip-hostname.js` in the server repo), so all three decide alike.
 * Zero React Native / Expo imports.
 */

// clip-hostname-rule:start
const HOST_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
// A top-level domain is letters, or an internationalized one in Punycode (`xn--p1ai` is .рф).
const TOP_LEVEL_DOMAIN = '(?:[a-z]{2,63}|xn--[a-z0-9](?:[a-z0-9-]{0,57}[a-z0-9])?)';
const PUBLIC_HOSTNAME_RE = new RegExp(`^(?:${HOST_LABEL}\\.)+${TOP_LEVEL_DOMAIN}$`);
// Names that only ever reach this machine or its local network.
const LOCAL_ONLY_NAMES = ['localhost', 'local', 'internal', 'home.arpa'];

/**
 * True for a DNS name on the public internet. IP literals, a trailing dot, local-only names
 * and malformed labels are refused; `hostname` is what `new URL(...).hostname` gives.
 */
export function isPublicHostname(hostname: unknown): boolean {
  if (typeof hostname !== 'string') return false;
  const lower = hostname.toLowerCase();
  if (LOCAL_ONLY_NAMES.some((name) => lower === name || lower.endsWith(`.${name}`))) return false;
  return PUBLIC_HOSTNAME_RE.test(lower);
}
// clip-hostname-rule:end

/** Directory handoff can permit an HTTP feed, never a private host or credentials. */
export function canLoadPreviewFeed(feedUrl: string, allowHttp: boolean) {
  try {
    const url = new URL(feedUrl);
    return !url.username && !url.password && isPublicHostname(url.hostname) &&
      (url.protocol === 'https:' || (allowHttp && url.protocol === 'http:'));
  } catch {
    return false;
  }
}

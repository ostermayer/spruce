/**
 * The canonical form of a web address that episode keys hash and that the server verifies them
 * by (`canonicalizeUrlNoQuery` in the server repo). Pure, so the feed privacy rules, which must
 * read addresses exactly as keys do, can share it without importing the Notes model.
 */

/**
 * Normalizes a URL for global cache deduplication:
 *  - Lowercases scheme & hostname
 *  - Strips userinfo (`user:pass@`), query string (`?...`), and fragment (`#...`)
 *  - Optionally trims trailing path slashes (keeping `/` for root)
 */
export function canonicalizeUrlWithoutQuery(
  rawUrl: string,
  trimTrailingSlash = true
): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const scheme = parsed.protocol.toLowerCase();
    const host = parsed.hostname.toLowerCase();
    const port = parsed.port ? `:${parsed.port}` : '';
    let pathname = parsed.pathname || '/';
    if (trimTrailingSlash && pathname.length > 1) {
      pathname = pathname.replace(/\/+$/, '') || '/';
    }
    return `${scheme}//${host}${port}${pathname}`;
  } catch {
    const noQuery = trimmed.split('#')[0].split('?')[0];
    return trimTrailingSlash && noQuery.length > 1
      ? noQuery.replace(/\/+$/, '')
      : noQuery;
  }
}

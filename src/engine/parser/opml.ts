/**
 * AntennaPod & Downcast-compatible OPML 1.0 / 2.0 Importer & Exporter.
 * Uses iterative bounded traversal (prevents stack overflow on deep XML), preserves
 * case-sensitive feed path/query tokens, and strips embedded credentials on export.
 */

import { syncsAsSubscription } from '../library/hiddenShows';
import { XMLParser } from 'fast-xml-parser';
import { Podcast } from '../../models/types';
import { escapeXml, normalizeFeedUrl } from '../utils/formatters';

export interface OpmlFeedEntry {
  title: string;
  xmlUrl: string;
  htmlUrl?: string;
  category?: string;
}

const MAX_OPML_DEPTH = 32;
const MAX_OPML_ENTRIES = 2000;

const opmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseAttributeValue: false,
  trimValues: true,
});

export function parseOpml(opmlXml: string): OpmlFeedEntry[] {
  const trimmed = opmlXml.trim();
  if (!trimmed) return [];

  const parsed = opmlParser.parse(trimmed) as Record<string, unknown>;
  const opml = parsed.opml as Record<string, unknown> | undefined;
  if (!opml || typeof opml !== 'object') {
    throw new Error('Invalid OPML document (missing <opml> root element).');
  }
  const body = opml.body as Record<string, unknown> | undefined;
  if (!body || !body.outline) {
    // Valid but empty OPML document
    return [];
  }

  const results: OpmlFeedEntry[] = [];
  const seenUrls = new Set<string>();

  const stack: Array<{ node: unknown; category?: string; depth: number }> = [];
  const pushChildren = (nodes: unknown, category: string | undefined, depth: number) => {
    if (!nodes || depth > MAX_OPML_DEPTH) return;
    const list = Array.isArray(nodes) ? nodes : [nodes];
    for (let i = list.length - 1; i >= 0; i--) {
      stack.push({ node: list[i], category, depth });
    }
  };

  pushChildren(body.outline, undefined, 0);

  while (stack.length > 0 && results.length < MAX_OPML_ENTRIES) {
    const current = stack.pop()!;
    const { node, category, depth } = current;
    if (!node || typeof node !== 'object') continue;
    const obj = node as Record<string, unknown>;

    let xmlUrl = '';
    let htmlUrl = '';
    let title = '';
    let text = '';

    for (const [key, val] of Object.entries(obj)) {
      if (!key.startsWith('@_') || typeof val !== 'string') continue;
      const attr = key.slice(2).toLowerCase();
      if (attr === 'xmlurl') xmlUrl = val.trim();
      else if (attr === 'htmlurl') htmlUrl = val.trim();
      else if (attr === 'title') title = val.trim();
      else if (attr === 'text') text = val.trim();
    }

    const label = title || text || xmlUrl;
    if (xmlUrl && /^https?:\/\//i.test(xmlUrl)) {
      const normalized = normalizeFeedUrl(xmlUrl);
      if (!seenUrls.has(normalized)) {
        seenUrls.add(normalized);
        results.push({
          title: label,
          // Preserve original xmlUrl so embedded private-feed credentials can be
          // extracted securely into Keychain by subscribeToFeed, while deduplicating by normalized URL.
          xmlUrl,
          htmlUrl: htmlUrl || undefined,
          category,
        });
      }
    }

    if (obj.outline) {
      const nextCategory = !xmlUrl && label ? label : category;
      pushChildren(obj.outline, nextCategory, depth + 1);
    }
  }

  return results;
}

export function exportOpml(
  podcasts: Podcast[],
  title = 'Spruce Podcast Subscriptions'
): string {
  const realPodcasts = podcasts.filter(
    (p) => syncsAsSubscription(p) && /^https?:\/\//i.test(p.feedUrl)
  );
  const nowRfc822 = new Date().toUTCString();

  const outlines = realPodcasts
    .sort((a, b) => a.title.localeCompare(b.title))
    .map((p) => {
      // Strip any embedded credentials before export
      const safeUrl = normalizeFeedUrl(p.feedUrl);
      const attrs = [
        `type="rss"`,
        `text="${escapeXml(p.title)}"`,
        `title="${escapeXml(p.title)}"`,
        `xmlUrl="${escapeXml(safeUrl)}"`,
      ];
      if (p.link) {
        attrs.push(`htmlUrl="${escapeXml(p.link)}"`);
      }
      return `    <outline ${attrs.join(' ')} />`;
    })
    .join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<opml version="2.0">',
    '  <head>',
    `    <title>${escapeXml(title)}</title>`,
    `    <dateCreated>${escapeXml(nowRfc822)}</dateCreated>`,
    '  </head>',
    '  <body>',
    outlines,
    '  </body>',
    '</opml>',
    '',
  ].join('\n');
}

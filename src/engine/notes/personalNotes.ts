/**
 * Pure personal-note ("My Notes") helpers: Markdown merging, personal-only Markdown rendering,
 * privacy filtering, and full-length local search (zero React Native / Expo imports).
 */

import { isPrivateEpisodeForNotes, EpisodeNote, PersonalNote, privateMarkdownKey } from './notesModel';
import { foldForSearch, searchTerms } from './archiveShows';

function yamlEscape(raw: string): string {
  return JSON.stringify(raw ?? '');
}

function formatIsoDate(epochMs: number): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return '';
  const d = new Date(epochMs);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function isPrivatePersonalNote(
  personal: Pick<PersonalNote, 'feedUrl' | 'isPrivateFeed'>,
  authenticatedFeed = false
): boolean {
  if (authenticatedFeed || personal.isPrivateFeed) return true;
  // A note made during Archive playback can have no feed on this device.
  return isPrivateEpisodeForNotes({ feedUrl: personal.feedUrl, mediaUrl: '' });
}

/**
 * Inserts `## My Notes\n\n<text>\n\n` before Spruce's sections (keeping YAML frontmatter
 * and the top title header intact at the start of the document when present).
 * Returns `markdown` unchanged when there is no personal text.
 */
export function withPersonalSection(
  markdown: string,
  personal?: Pick<PersonalNote, 'markdown'> | null
): string {
  const body = personal?.markdown.trim();
  if (!body) return markdown;

  const section = `## My Notes\n\n${body}\n\n`;
  if (!markdown.trim()) return section;

  // Always skip past YAML frontmatter first so frontmatter text can never be split.
  const fmMatch = /^---\n[\s\S]*?\n---\n*/.exec(markdown);
  const fmPrefix = fmMatch ? fmMatch[0] : '';
  const bodyPart = fmMatch ? markdown.slice(fmPrefix.length) : markdown;

  const firstH2 = bodyPart.search(/(?:^|\n)## /);
  if (firstH2 >= 0) {
    const splitAt = bodyPart[firstH2] === '\n' ? firstH2 + 1 : firstH2;
    const before = `${fmPrefix}${bodyPart.slice(0, splitAt)}`.replace(/\n+$/, '');
    const after = bodyPart.slice(splitAt);
    return before ? `${before}\n\n${section}${after}` : `${section}${after}`;
  }

  if (fmPrefix) {
    const fm = fmPrefix.replace(/\n+$/, '');
    const rest = bodyPart.replace(/^\n+/, '');
    return rest ? `${fm}\n\n${section}${rest}` : `${fm}\n\n${section}`;
  }

  return `${section}${bodyPart.replace(/^\n+/, '')}`;
}

/** Renders a complete standalone `.md` document for an episode with only personal notes. */
export function renderPersonalOnlyMarkdown(
  personal: PersonalNote,
  options?: { isPrivate?: boolean }
): string {
  const isPrivate = isPrivatePersonalNote(personal, Boolean(options?.isPrivate));
  const title = personal.episodeTitle?.trim() || 'Untitled Episode';
  const podcast = personal.podcastTitle?.trim() || 'Unknown show';
  const published = formatIsoDate(personal.publishedAt);
  const feedLine = !isPrivate && personal.feedUrl?.trim()
    ? [`feed_url: ${yamlEscape(personal.feedUrl.trim())}`]
    : [];

  const frontmatter = [
    '---',
    `title: ${yamlEscape(title)}`,
    `podcast: ${yamlEscape(podcast)}`,
    `published: ${yamlEscape(published)}`,
    `episode_key: ${yamlEscape(isPrivate ? privateMarkdownKey(personal.episodeKey) : personal.episodeKey)}`,
    ...feedLine,
    'generator: "Spruce"',
    'tags: [podcast, spruce-notes]',
    '---',
  ].join('\n');

  const meta = `> **Podcast:** ${podcast}${published ? ` • **Published:** ${published}` : ''}`;
  const body = personal.markdown.trim();
  return `${frontmatter}\n\n# ${title}\n\n${meta}\n\n## My Notes\n\n${body}\n`;
}

const UNSAFE_URI_CHARS = /[\u0000-\u001F\u007F\s]/;

/**
 * Strict URI allowlist for My Notes links (both rich-text editor and Markdown guard).
 * Allows only explicit `https:`, `http:`, and `mailto:` destinations; rejects
 * `javascript:`, `file:`, `data:`, `vbscript:`, control-character obfuscation,
 * protocol-relative (`//...`), and relative filesystem paths (`/etc/passwd`).
 */
export function isSafeNoteLinkUri(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || UNSAFE_URI_CHARS.test(trimmed)) return false;
  if (trimmed.startsWith('//')) return false;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
    if (!/^https?:\/\/[^/\s]/i.test(trimmed)) return false;
    return parsed.hostname.length > 0;
  }

  if (parsed.protocol === 'mailto:') {
    return parsed.pathname.trim().length > 0;
  }

  return false;
}

/**
 * Detects Markdown syntax that TipTap StarterKit + Link cannot faithfully preserve:
 * GFM tables, footnotes, images, reference-style links, raw HTML tags, task checkboxes,
 * display math blocks, or unsafe / non-http(s)/mailto link destinations.
 */
export function hasUnsupportedRichMarkdown(markdown: string): boolean {
  if (!markdown.trim()) return false;
  // Leading YAML frontmatter block (must contain at least one key: value line)
  if (/^---\n(?:[A-Za-z0-9_-]+\s*:[^\n]*\n)+---(?:\n|$)/.test(markdown.trimStart())) return true;
  // GFM table separator row (e.g. | --- | --- | or --- | ---)
  if (/^\s*\|?\s*:?-{3,}:?\s*\|/m.test(markdown)) return true;
  // Footnote references or definitions ([^1], [^note]: ...)
  if (/\[\^[^\]]+\]/.test(markdown)) return true;
  // Markdown images (![alt](url)) - no Image extension in StarterKit
  if (/!\[[^\]]*\]\([^)]*\)/.test(markdown)) return true;
  // Reference-style link definitions ([id]: https://...) or usages ([text][id])
  if (/^\s*\[[^\]]+\]:\s+\S+/m.test(markdown) || /\[[^\]]+\]\[[^\]]*\]/.test(markdown)) {
    return true;
  }
  // Inline Markdown links with unsafe or non-http(s)/mailto destinations
  const inlineLinkPattern =
    /\[[^\]\n]+\]\(\s*(?:<([^>\n]+)>|((?:[^\s()]|\([^\s()]*\))+))(?:\s+[^)\n]*)?\s*\)/g;
  for (const match of markdown.matchAll(inlineLinkPattern)) {
    if (match.index !== undefined && match.index > 0 && markdown[match.index - 1] === '!') {
      continue;
    }
    const href = match[1] ?? match[2] ?? '';
    if (!isSafeNoteLinkUri(href)) {
      return true;
    }
  }
  // Angle-bracket autolinks with non-http(s)/mailto schemes (e.g. <javascript:...>, <file:///...>)
  const angleSchemePattern = /<([a-zA-Z][a-zA-Z0-9+.-]*:[^>\s]+)>/g;
  for (const match of markdown.matchAll(angleSchemePattern)) {
    if (!isSafeNoteLinkUri(match[1])) {
      return true;
    }
  }
  // Raw HTML comments or tags (excluding standard <https://...> and <mailto:...> autolinks)
  const withoutAutolinks = markdown.replace(/<(?:https?:\/\/|mailto:)[^>\s]+>/gi, '');
  if (/<!--[\s\S]*?-->|<\/?[a-zA-Z][a-zA-Z0-9-]*(\s[^>]*)?\/?>/.test(withoutAutolinks)) {
    return true;
  }
  // Task list checkboxes (- [ ] or - [x])
  if (/^\s*[-*+]\s+\[[ xX]\]\s+/m.test(markdown)) return true;
  // Display math fences ($$)
  if (/^\s*\$\$/m.test(markdown)) return true;
  return false;
}

/** Normalizes benign Markdown formatting whitespace so round-trip comparison ignores cosmetic spacing. */
export function normalizeMarkdownForRoundTrip(markdown: string): string {
  return markdown
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Full searchable text for a personal note (never truncates long notes). */
export function personalNoteSearchText(p: PersonalNote): string {
  return [p.podcastTitle, p.episodeTitle, p.markdown].filter(Boolean).join('\n');
}

/** Searches personal notes locally with folded matching across the entire markdown text. */
export function searchPersonalNotes(
  personalNotes: readonly PersonalNote[],
  query: string
): PersonalNote[] {
  const terms = searchTerms(query);
  if (terms.length === 0) return [];
  const matches: PersonalNote[] = [];
  for (const p of personalNotes) {
    if (!p.markdown.trim()) continue;
    const folded = foldForSearch(personalNoteSearchText(p));
    if (terms.every((t) => folded.includes(t))) {
      matches.push(p);
    }
  }
  return matches.sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));
}

/** Extracts a short quote snippet around the first matched term in a personal note. */
export function personalNoteMatchSnippet(p: PersonalNote, query: string, maxChars = 180): string {
  const raw = p.markdown.trim();
  if (!raw) return '';
  const terms = searchTerms(query);
  const lower = raw.toLowerCase();
  let matchIdx = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx >= 0 && (matchIdx < 0 || idx < matchIdx)) matchIdx = idx;
  }
  if (matchIdx < 0) return raw.slice(0, maxChars);
  const start = Math.max(0, matchIdx - 40);
  const slice = raw.slice(start, start + maxChars).replace(/\s+/g, ' ').trim();
  return start > 0 ? `…${slice}` : slice;
}

/** Lightweight view model for rendering a personal-only hit inside `NotesSearchResults`. */
export function personalNoteAsSearchEpisodeNote(p: PersonalNote): EpisodeNote {
  return {
    id: p.episodeKey,
    episodeKey: p.episodeKey,
    episodeId: p.episodeId,
    podcastId: p.podcastId,
    podcastTitle: p.podcastTitle || 'Unknown show',
    episodeTitle: p.episodeTitle || 'Untitled Episode',
    artworkUrl: p.artworkUrl,
    feedUrl: p.feedUrl || '',
    isPrivateFeed: p.isPrivateFeed,
    episodeGuid: '',
    mediaUrl: '',
    publishedAt: p.publishedAt || 0,
    listenedAt: p.updatedAt || p.createdAt,
    durationSec: 0,
    status: 'ready',
    summary: '',
    highlights: [],
    booksAndTools: [],
    peopleAndOrgs: [],
    links: [],
    figuresAndQuotes: [],
    tags: [],
    transcript: [],
    notesMarkdown: '',
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

/**
 * AntennaPod-inspired Feed Parser Engine.
 * Supports RSS 2.0, Atom 1.0, iTunes namespace, Podcasting 2.0 (chapters,
 * transcripts, funding, seasons), Podlove Simple Chapters (psc:chapters),
 * show-notes timestamp extraction, JSON Chapters, and SRT/WebVTT transcripts.
 */

import { XMLParser } from 'fast-xml-parser';
import {
  Chapter,
  DEFAULT_PODCAST_SETTINGS,
  Episode,
  EpisodeContentLink,
  MediaType,
  Podcast,
  TranscriptCue,
} from '../../models/types';
import {
  buildBasicAuthHeader,
  decodeHtmlEntities,
  extractCredentialsFromUrl,
  normalizeFeedUrl,
  parseDurationToMs,
  stableId,
  stripHtmlToText,
} from '../utils/formatters';
import { parseValueBlockFromNode } from '../v4v/value4value';
import { isVideoWatchPageUrl } from '../playback/videoSources';
import { deriveFallbackGuid, stripQueryAndFragment } from './episodeGuid';
import { canLoadPreviewFeed } from '../utils/publicHost';
import { secureImageUrl } from '../utils/artwork';

export { deriveFallbackGuid } from './episodeGuid';

export interface ParsedFeedResult {
  /** Transient alert identity. Only these items may inherit a GUID from a matching enclosure. */
  fallbackGuids: ReadonlySet<string>;
  podcast: Podcast;
  episodes: Episode[];
  /** `<itunes:new-feed-url>`: the publisher moved the feed permanently. */
  newFeedUrl?: string;
}

export interface ParseFeedOptions {
  /** Base for relative URLs when the feed was served from another URL (redirect). */
  baseUrl?: string;
  /**
   * Stored GUID by media URL for this show. An item without a GUID whose media URL is
   * stored keeps that GUID, so its episode id never changes when the fallback rules or the
   * feed's other items change.
   */
  guidByMediaUrl?: ReadonlyMap<string, string>;
}

export interface FetchFeedOptions {
  publicPreview?: boolean;
  username?: string;
  password?: string;
  etag?: string;
  lastModified?: string;
  existingPodcastId?: string;
  guidByMediaUrl?: ReadonlyMap<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface FetchFeedResult {
  notModified: boolean;
  etag?: string;
  lastModified?: string;
  parsed?: ParsedFeedResult;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_FEED_BYTES = 12 * 1024 * 1024; // 12 MB guard against runaway XML feeds
const MAX_TRANSCRIPT_BYTES = 5 * 1024 * 1024;

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  cdataPropName: '__cdata',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  allowBooleanAttributes: true,
});

function asArray<T>(val: T | T[] | undefined | null): T[] {
  if (val === undefined || val === null) return [];
  return Array.isArray(val) ? val : [val];
}

function getText(node: unknown): string {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string') return node.trim();
  if (typeof node === 'number' || typeof node === 'boolean') return String(node);
  if (typeof node === 'object') {
    const obj = node as Record<string, unknown>;
    if (typeof obj.__cdata === 'string') return obj.__cdata.trim();
    if (typeof obj['#text'] === 'string') return obj['#text'].trim();
    if (typeof obj['#text'] === 'number') return String(obj['#text']);
  }
  return '';
}

/** Display text: feeds often escape typographic characters as numeric references. */
function getPlainText(node: unknown): string {
  return decodeHtmlEntities(getText(node));
}

function getAttr(node: unknown, attr: string): string {
  if (!node || typeof node !== 'object') return '';
  const val = (node as Record<string, unknown>)[`@_${attr}`];
  return typeof val === 'string' ? val.trim() : '';
}

function detectMediaType(mimeType: string, url: string): MediaType {
  const lowerMime = mimeType.trim().toLowerCase();
  if (lowerMime.startsWith('audio/')) return 'audio';
  if (
    lowerMime.startsWith('video/') ||
    lowerMime === 'application/x-mpegurl' ||
    lowerMime === 'application/vnd.apple.mpegurl'
  ) {
    return 'video';
  }
  if (/\.(mp4|m4v|mov|webm|mkv|m3u8)(\?|$)/i.test(url)) return 'video';
  return 'audio';
}

/**
 * A URL as the feed means it. WordPress and others escape the `&` in a URL once more than XML
 * needs (`&#038;`, `&#38;`, `&#x26;`, `&amp;amp;`), and the XML parser decodes only the named
 * XML entities, so `list=` would hide behind `&#038;`. Every URL the parse keeps is decoded
 * here once, from the feed's text; a percent escape such as `%26` stays as written.
 */
function feedUrlText(raw: string): string {
  return decodeHtmlEntities(raw).trim();
}

function resolveFeedRelativeUrl(rawUrl: string, baseFeedUrl: string): string {
  const trimmed = feedUrlText(rawUrl);
  if (!trimmed) return '';
  if (trimmed.startsWith('//')) return `https:${trimmed}`;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  try {
    return new URL(trimmed, baseFeedUrl).toString();
  } catch {
    return trimmed;
  }
}

function parseSrcsetBestUrl(srcset: string, baseFeedUrl: string): string {
  if (!srcset) return '';
  // Parse srcset candidates without splitting commas embedded inside URL paths
  // (e.g., Cloudinary/Cloudflare `w_1400,h_1400,c_fill/cover.jpg 1400w`).
  let bestUrl = '';
  let bestWidth = -1;
  let i = 0;
  const len = srcset.length;

  while (i < len) {
    while (i < len && (srcset[i] === ',' || /\s/.test(srcset[i]))) i++;
    if (i >= len) break;

    const urlStart = i;
    while (i < len && !/\s/.test(srcset[i])) {
      if (srcset[i] === ',' && /^(?:https?:\/\/|\/\/)/i.test(srcset.slice(i + 1))) {
        break;
      }
      i++;
    }
    let candidate = srcset.slice(urlStart, i);
    let width = 0;

    if (candidate.endsWith(',')) {
      candidate = candidate.replace(/,+$/, '');
    } else {
      while (i < len && /\s/.test(srcset[i])) i++;
      if (i < len && srcset[i] !== ',') {
        const descStart = i;
        while (i < len && srcset[i] !== ',') i++;
        const desc = srcset.slice(descStart, i).trim();
        const widthMatch = desc.match(/^(\d+)w$/i);
        if (widthMatch) width = parseInt(widthMatch[1], 10);
      }
    }

    if (i < len && srcset[i] === ',') i++;
    if (!candidate) continue;

    if (width >= bestWidth) {
      bestWidth = width;
      bestUrl = candidate;
    }
  }
  return bestUrl ? resolveFeedRelativeUrl(bestUrl, baseFeedUrl) : '';
}

function parseExplicit(val: unknown): boolean {
  const s = getText(val).toLowerCase();
  return s === 'yes' || s === 'true' || s === 'explicit';
}

function parsePubDate(raw: unknown): number {
  const s = getText(raw);
  if (!s) return 0;
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/** The node's picture, over https (`secureImageUrl`): iOS refuses a plain http image. */
function extractImageUrl(node: Record<string, unknown>, baseFeedUrl = ''): string {
  return secureImageUrl(findImageUrl(node, baseFeedUrl));
}

function findImageUrl(node: Record<string, unknown>, baseFeedUrl: string): string {
  // 1. Podcasting 2.0 <podcast:images srcset="..." /> (highest resolution first)
  const p20Images = node['podcast:images'];
  if (p20Images) {
    for (const entry of asArray(p20Images)) {
      const srcset = getAttr(entry, 'srcset');
      const best = parseSrcsetBestUrl(srcset, baseFeedUrl);
      if (best) return best;
    }
  }

  // 2. Standard <itunes:image href="..." />
  const itunesImg = node['itunes:image'];
  if (itunesImg) {
    for (const entry of asArray(itunesImg)) {
      const href = getAttr(entry, 'href') || getText(entry);
      if (href) return resolveFeedRelativeUrl(href, baseFeedUrl);
    }
  }

  // 3. <media:thumbnail> (both direct and nested inside one or more <media:group> nodes for video feeds)
  const mediaGroups = asArray(node['media:group']).filter(
    (g): g is Record<string, unknown> => Boolean(g && typeof g === 'object')
  );
  const rawThumbs = [
    ...asArray(node['media:thumbnail']),
    ...mediaGroups.flatMap((g) => asArray(g['media:thumbnail'])),
  ];
  if (rawThumbs.length > 0) {
    let bestThumb = '';
    let bestWidth = -1;
    for (const thumb of rawThumbs) {
      const url = getAttr(thumb, 'url') || getText(thumb);
      if (!url) continue;
      const w = parseInt(getAttr(thumb, 'width'), 10) || 0;
      if (w >= bestWidth) {
        bestWidth = w;
        bestThumb = url;
      }
    }
    if (bestThumb) return resolveFeedRelativeUrl(bestThumb, baseFeedUrl);
  }

  // 4. <media:content medium="image" />
  const rawMediaContent = [
    ...asArray(node['media:content']),
    ...mediaGroups.flatMap((g) => asArray(g['media:content'])),
  ];
  for (const item of rawMediaContent) {
    const url = getAttr(item, 'url');
    const medium = getAttr(item, 'medium').toLowerCase();
    const type = getAttr(item, 'type').toLowerCase();
    if (url && (medium === 'image' || type.startsWith('image/'))) {
      return resolveFeedRelativeUrl(url, baseFeedUrl);
    }
  }

  // 5. Standard RSS <image><url>...</url></image>
  const img = node.image as Record<string, unknown> | undefined;
  if (img) {
    const url = getText(img.url) || getAttr(img, 'href') || getText(img);
    if (url) return resolveFeedRelativeUrl(url, baseFeedUrl);
  }

  // 6. Atom <logo> / <icon>
  const atomImg = getText(node.logo) || getText(node.icon);
  return atomImg ? resolveFeedRelativeUrl(atomImg, baseFeedUrl) : '';
}

interface MediaCandidate {
  url: string;
  mimeType: string;
  mediaType: MediaType;
  fileSizeBytes: number;
  durationSec?: number;
  bitrate?: number;
}

function collectMediaCandidates(
  item: Record<string, unknown>,
  baseFeedUrl: string
): MediaCandidate[] {
  const candidates: MediaCandidate[] = [];
  const seen = new Set<string>();

  const pushCandidate = (
    rawUrl: string,
    rawType: string,
    lenBytes: number,
    mediumHint = '',
    durationSec?: number,
    bitrate?: number
  ) => {
    const url = resolveFeedRelativeUrl(rawUrl, baseFeedUrl);
    if (!url || !/^https?:\/\//i.test(url) || seen.has(url)) return;
    const type = rawType.trim().toLowerCase();
    const medium = mediumHint.trim().toLowerCase();
    if (
      medium === 'image' ||
      type.startsWith('image/') ||
      type === 'text/html' ||
      type.includes('bittorrent') ||
      /\.torrent(\?|$)/i.test(url)
    ) {
      return;
    }

    const isRecognizedMedia =
      type.startsWith('audio/') ||
      type.startsWith('video/') ||
      type === 'application/x-mpegurl' ||
      type === 'application/vnd.apple.mpegurl' ||
      medium === 'audio' ||
      medium === 'video' ||
      /\.(mp3|m4a|aac|ogg|opus|wav|flac|mp4|m4v|mov|webm|mkv|m3u8)(\?|$)/i.test(url);

    if (!isRecognizedMedia) return;
    seen.add(url);

    const inferredMime =
      type ||
      (medium === 'video' || /\.(mp4|m4v|mov|webm|mkv|m3u8)(\?|$)/i.test(url)
        ? 'video/mp4'
        : 'audio/mpeg');
    const mediaType: MediaType =
      medium === 'video'
        ? 'video'
        : medium === 'audio'
          ? 'audio'
          : detectMediaType(inferredMime, url);

    candidates.push({
      url,
      mimeType: inferredMime,
      mediaType,
      fileSizeBytes: Number.isFinite(lenBytes) && lenBytes > 0 ? lenBytes : 0,
      durationSec: durationSec && durationSec > 0 ? durationSec : undefined,
      bitrate: bitrate && bitrate > 0 ? bitrate : undefined,
    });
  };

  // 1. Standard RSS <enclosure>
  for (const enc of asArray(item.enclosure)) {
    pushCandidate(
      getAttr(enc, 'url'),
      getAttr(enc, 'type'),
      parseInt(getAttr(enc, 'length'), 10)
    );
  }

  // 2. Podcasting 2.0 <podcast:alternateEnclosure> with nested <podcast:source uri="..." />
  for (const alt of asArray(item['podcast:alternateEnclosure'])) {
    if (!alt || typeof alt !== 'object') continue;
    const altObj = alt as Record<string, unknown>;
    const altType = getAttr(altObj, 'type');
    const altLen = parseInt(getAttr(altObj, 'length'), 10);
    const altBitrate = parseInt(getAttr(altObj, 'bitrate'), 10);
    for (const src of asArray(altObj['podcast:source'])) {
      const uri = getAttr(src, 'uri');
      if (!uri) continue;
      const srcType = getAttr(src, 'contentType') || altType;
      if (
        srcType.toLowerCase().includes('bittorrent') ||
        /^magnet:/i.test(uri) ||
        /\.torrent(\?|$)/i.test(uri)
      ) {
        continue;
      }
      pushCandidate(uri, srcType, altLen, '', undefined, altBitrate);
    }
  }

  // 3. Direct <media:content> and one or more <media:group><media:content> (TWiT, Vimeo, PeerTube, video RSS)
  const mediaGroups = asArray(item['media:group']).filter(
    (g): g is Record<string, unknown> => Boolean(g && typeof g === 'object')
  );
  const mediaContents = [
    ...asArray(item['media:content']),
    ...mediaGroups.flatMap((g) => asArray(g['media:content'])),
  ];
  for (const mc of mediaContents) {
    pushCandidate(
      getAttr(mc, 'url'),
      getAttr(mc, 'type'),
      parseInt(getAttr(mc, 'fileSize'), 10),
      getAttr(mc, 'medium'),
      parseFloat(getAttr(mc, 'duration')),
      parseInt(getAttr(mc, 'bitrate'), 10)
    );
  }

  return candidates;
}

const MAX_CONTENT_LINKS_PER_EPISODE = 10;

const MP4_PRIORITY = 3;
const HLS_PRIORITY = 2;
const OTHER_VIDEO_PRIORITY = 1;
const HLS_MIME_TYPES = new Set(['application/x-mpegurl', 'application/vnd.apple.mpegurl']);
const MP4_EXTENSIONS = new Set(['mp4', 'm4v']);
const OTHER_VIDEO_EXTENSIONS = new Set(['webm', 'mkv', 'mov', 'avi', 'ogv']);
const VIDEO_URL_EXTENSION_RE = /\.([a-z0-9]{2,5})(?:[?#]|$)/i;

/**
 * Ranks an alternate video: MP4, then HLS, then anything else. A recognized file extension
 * wins over the type, since an untyped candidate's type is only a guess (`collectMediaCandidates`
 * calls any untyped video `video/mp4`, a WebM file included).
 */
function videoFormatPriority(candidate: MediaCandidate): number {
  const extension = VIDEO_URL_EXTENSION_RE.exec(candidate.url)?.[1]?.toLowerCase();
  if (extension && MP4_EXTENSIONS.has(extension)) return MP4_PRIORITY;
  if (extension === 'm3u8') return HLS_PRIORITY;
  if (extension && OTHER_VIDEO_EXTENSIONS.has(extension)) return OTHER_VIDEO_PRIORITY;
  const mime = candidate.mimeType.split(';')[0].trim().toLowerCase();
  if (mime === 'video/mp4') return MP4_PRIORITY;
  return HLS_MIME_TYPES.has(mime) ? HLS_PRIORITY : OTHER_VIDEO_PRIORITY;
}

/**
 * Picks the best opposite-type media candidate (`podcast:alternateEnclosure` / `media:content`).
 * For alternate video, prefers MP4 first, then HLS (`.m3u8`), tie-breaking by bitrate.
 */
function selectPreferredAlternate(
  candidates: MediaCandidate[],
  primaryMediaType: MediaType
): MediaCandidate | undefined {
  const oppositeType: MediaType = primaryMediaType === 'audio' ? 'video' : 'audio';
  // A YouTube or Spotify page is no stream: it becomes a content link (`withWatchPageLinks`).
  const matching = candidates.filter(
    (c) => c.mediaType === oppositeType && !isVideoWatchPageUrl(c.url)
  );
  if (matching.length === 0) return undefined;
  return matching.sort((a, b) => {
    if (oppositeType === 'video') {
      const rankDiff = videoFormatPriority(b) - videoFormatPriority(a);
      if (rankDiff !== 0) return rankDiff;
    }
    return (b.bitrate ?? 0) - (a.bitrate ?? 0);
  })[0];
}

/** YouTube or Spotify pages the item gives as `podcast:alternateEnclosure` sources, any type. */
function alternateEnclosurePages(item: Record<string, unknown>, baseFeedUrl: string): string[] {
  const pages: string[] = [];
  for (const alt of asArray(item['podcast:alternateEnclosure'])) {
    if (!alt || typeof alt !== 'object') continue;
    for (const src of asArray((alt as Record<string, unknown>)['podcast:source'])) {
      const url = resolveFeedRelativeUrl(getAttr(src, 'uri'), baseFeedUrl);
      if (url && isVideoWatchPageUrl(url) && !pages.includes(url)) pages.push(url);
    }
  }
  return pages;
}

/**
 * The content links plus any YouTube or Spotify page a feed gave as a media source: Watch Video
 * opens it in that app at the current time, and the player never loads it. In the server's
 * order (notes-server `readItemVideoIds`): the alternate-enclosure pages first, marked so Watch
 * Video ranks them above the item's `<link>`, then the `podcast:contentLink`s, then a page
 * another media source named (which the server does not read).
 */
function withWatchPageLinks(
  item: Record<string, unknown>,
  links: EpisodeContentLink[] | undefined,
  candidates: readonly MediaCandidate[],
  baseFeedUrl: string
): EpisodeContentLink[] | undefined {
  const declared = links ?? [];
  const alternates = alternateEnclosurePages(item, baseFeedUrl).map((href) => {
    const label = declared.find((link) => link.href === href)?.label;
    return { href, ...(label ? { label } : {}), alternate: true as const };
  });
  // A content link equal to an alternate page stays too: it declares the video on its own,
  // when Watch Video reads no episode video in the alternate (a playlist page).
  const taken = new Set([...alternates, ...declared].map((link) => link.href));
  const others = [...new Set(candidates.map((c) => c.url))]
    .filter((url) => isVideoWatchPageUrl(url) && !taken.has(url))
    .map((href) => ({ href }));
  const merged = [...alternates, ...declared, ...others];
  return merged.length > 0 ? merged.slice(0, MAX_CONTENT_LINKS_PER_EPISODE) : undefined;
}

function extractContentLinks(
  node: Record<string, unknown>,
  baseFeedUrl: string
): EpisodeContentLink[] | undefined {
  const rawNodes = asArray(node['podcast:contentLink']);
  if (rawNodes.length === 0) return undefined;
  const seen = new Set<string>();
  const links: EpisodeContentLink[] = [];
  for (const entry of rawNodes) {
    const rawHref = getAttr(entry, 'href');
    if (!rawHref) continue;
    const href = resolveFeedRelativeUrl(rawHref, baseFeedUrl);
    if (!href || !/^https?:\/\//i.test(href) || seen.has(href)) continue;
    seen.add(href);
    const label = getPlainText(entry) || undefined;
    links.push(label ? { href, label } : { href });
    if (links.length >= MAX_CONTENT_LINKS_PER_EPISODE) break;
  }
  return links.length > 0 ? links : undefined;
}

function parsePodloveChapters(item: Record<string, unknown>): Chapter[] {
  const container = item['psc:chapters'] as Record<string, unknown> | undefined;
  if (!container) return [];
  const rawChapters = asArray(container['psc:chapter']);
  const chapters: Chapter[] = [];

  for (let i = 0; i < rawChapters.length; i++) {
    const ch = rawChapters[i];
    const startRaw = getAttr(ch, 'start');
    const title = getAttr(ch, 'title');
    if (!startRaw || !title) continue;
    const startMs = parseDurationToMs(startRaw);
    chapters.push({
      id: `psc_${i}_${startMs}`,
      startMs,
      title,
      href: feedUrlText(getAttr(ch, 'href')) || undefined,
      imageUrl: webImageUrl(feedUrlText(getAttr(ch, 'image'))),
    });
  }

  return sortAndFinalizeChapters(chapters);
}

export function extractChaptersFromShowNotes(
  plainText: string,
  maxDurationMs?: number
): Chapter[] {
  if (!plainText) return [];
  const lines = plainText.split('\n');
  const chapters: Chapter[] = [];
  const linePattern =
    /^\s*[\[(]?((?:\d{1,2}:)?\d{1,2}:\d{2})[\])]?\s*(?:[-–—:|•]\s*|\s+)(.{2,140})$/;

  for (const line of lines) {
    const match = line.match(linePattern);
    if (!match) continue;
    const startMs = parseDurationToMs(match[1]);
    if (maxDurationMs && maxDurationMs > 0 && startMs > maxDurationMs) continue;
    const title = match[2].trim();
    if (!title || /^https?:\/\//i.test(title)) continue;
    chapters.push({
      id: `note_${chapters.length}_${startMs}`,
      startMs,
      title,
    });
  }

  if (chapters.length < 2) return [];
  return sortAndFinalizeChapters(chapters);
}

/**
 * A publisher's chapter picture, only as a web URL: a feed must never name a picture Spruce
 * cached from another episode's file (`chapter-image:`) or a path on this device. Over https,
 * as iOS loads it (`secureImageUrl`).
 */
function webImageUrl(value: unknown): string | undefined {
  return typeof value === 'string' && /^https?:\/\//i.test(value.trim()) ? secureImageUrl(value) : undefined;
}

function sortAndFinalizeChapters(chapters: Chapter[]): Chapter[] {
  const sorted = [...chapters].sort((a, b) => a.startMs - b.startMs);
  const deduped: Chapter[] = [];
  for (const ch of sorted) {
    if (deduped.length === 0 || deduped[deduped.length - 1].startMs !== ch.startMs) {
      deduped.push(ch);
    }
  }
  for (let i = 0; i < deduped.length - 1; i++) {
    if (!deduped[i].endMs) {
      deduped[i].endMs = deduped[i + 1].startMs;
    }
  }
  return deduped;
}

export function parsePodcasting20JsonChapters(jsonData: unknown): Chapter[] {
  if (!jsonData || typeof jsonData !== 'object') return [];
  const rawChapters = (jsonData as { chapters?: unknown[] }).chapters;
  if (!Array.isArray(rawChapters)) return [];

  const chapters: Chapter[] = [];
  for (let i = 0; i < rawChapters.length; i++) {
    const entry = rawChapters[i] as Record<string, unknown>;
    const startTimeSec =
      typeof entry.startTime === 'number'
        ? entry.startTime
        : parseFloat(String(entry.startTime ?? ''));
    if (!Number.isFinite(startTimeSec) || startTimeSec < 0) continue;
    if (entry.toc === false) continue;

    const title =
      typeof entry.title === 'string' && entry.title.trim()
        ? entry.title.trim()
        : `Chapter ${i + 1}`;
    const startMs = Math.round(startTimeSec * 1000);
    chapters.push({
      id: `p20_${i}_${startMs}`,
      startMs,
      title,
      href: typeof entry.url === 'string' ? entry.url : undefined,
      imageUrl: webImageUrl(entry.img),
    });
  }

  return sortAndFinalizeChapters(chapters);
}

export function parseTranscript(content: string, mimeType?: string): TranscriptCue[] {
  const trimmed = content.trim();
  if (!trimmed) return [];

  const lowerMime = (mimeType ?? '').toLowerCase();
  if (lowerMime.includes('json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        segments?: Array<{
          startTime?: number;
          endTime?: number;
          speaker?: string;
          body?: string;
        }>;
      };
      if (Array.isArray(parsed.segments)) {
        return parsed.segments
          .slice(0, 10_000)
          .filter((s) => typeof s.body === 'string' && s.body.trim().length > 0)
          .map((s) => ({
            startMs: Math.round((s.startTime ?? 0) * 1000),
            endMs: Math.round((s.endTime ?? (s.startTime ?? 0) + 3) * 1000),
            speaker: s.speaker || undefined,
            text: stripHtmlToText(s.body ?? ''),
          }));
      }
    } catch {
      // Fall through to SRT/VTT/plain text
    }
  }

  const normalized = trimmed.replace(/\r\n/g, '\n').replace(/^WEBVTT[^\n]*\n+/i, '');
  const blocks = normalized.split(/\n{2,}/);
  const cues: TranscriptCue[] = [];
  const timingRe =
    /((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{1,3})\s*-->\s*((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{1,3})/;

  for (const block of blocks) {
    if (cues.length >= 10_000) break;
    const lines = block
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) continue;
    const timingLineIdx = lines.findIndex((l) => timingRe.test(l));
    if (timingLineIdx === -1) continue;

    const match = lines[timingLineIdx].match(timingRe);
    if (!match) continue;
    const startMs = parseDurationToMs(match[1]);
    const endMs = parseDurationToMs(match[2]);
    const rawText = lines.slice(timingLineIdx + 1).join(' ');
    const speakerMatch = rawText.match(/^<v\s+([^>]+)>([\s\S]*)$/i);
    const speaker = speakerMatch ? speakerMatch[1].trim() : undefined;
    const text = stripHtmlToText(speakerMatch ? speakerMatch[2] : rawText);
    if (!text) continue;
    cues.push({ startMs, endMs, speaker, text });
  }

  if (cues.length > 0) return cues;

  return [{ startMs: 0, endMs: 0, text: stripHtmlToText(trimmed) }];
}

function parseRssFeed(
  channel: Record<string, unknown>,
  feedUrl: string,
  podcastId: string,
  options: ParseFeedOptions = {}
): ParsedFeedResult {
  const now = Date.now();
  const baseUrl = options.baseUrl ?? feedUrl;
  const title = getPlainText(channel.title) || 'Untitled Podcast';
  const author =
    getPlainText(channel['itunes:author']) ||
    getPlainText(channel['dc:creator']) ||
    getPlainText(channel.managingEditor) ||
    '';
  const rawDesc =
    getText(channel['content:encoded']) ||
    getText(channel.description) ||
    getText(channel['itunes:summary']);
  const description = stripHtmlToText(rawDesc);
  const artworkUrl = extractImageUrl(channel, baseUrl);
  const link = feedUrlText(getText(channel.link));
  const language = getText(channel.language) || undefined;
  const explicit = parseExplicit(channel['itunes:explicit']);

  const categories: string[] = [];
  for (const cat of asArray(channel['itunes:category'])) {
    const catName = decodeHtmlEntities(getAttr(cat, 'text')) || getPlainText(cat);
    if (catName && !categories.includes(catName)) categories.push(catName);
  }
  for (const cat of asArray(channel.category)) {
    const catName = getPlainText(cat);
    if (catName && !categories.includes(catName)) categories.push(catName);
  }

  const fundingNode = asArray(channel['podcast:funding'])[0];
  const fundingUrl = feedUrlText(getAttr(fundingNode, 'url')) || undefined;
  const fundingLabel = getText(fundingNode) || undefined;
  const valueBlock = parseValueBlockFromNode(channel);

  const podcast: Podcast = {
    id: podcastId,
    feedUrl,
    title,
    author,
    description,
    artworkUrl,
    link: link || undefined,
    language,
    categories,
    explicit,
    lastRefreshedAt: now,
    subscribedAt: now,
    // Settings revision: 0 until the user edits them, so defaults never win a sync.
    updatedAt: 0,
    fundingUrl,
    fundingLabel,
    valueBlock,
    settings: { ...DEFAULT_PODCAST_SETTINGS },
  };

  const rawItems = asArray(channel.item);
  const episodes: Episode[] = [];
  const seenGuids = new Set<string>();
  const fallbackGuids = new Set<string>();
  const linkCounts = countItemLinks(rawItems);
  const mediaPathCounts = countMediaPaths(
    rawItems.map((it) =>
      it && typeof it === 'object'
        ? (collectMediaCandidates(it as Record<string, unknown>, baseUrl)[0]?.url ?? '')
        : ''
    )
  );

  for (const rawItem of rawItems) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const item = rawItem as Record<string, unknown>;

    const candidates = collectMediaCandidates(item, baseUrl);
    if (candidates.length === 0) continue;

    // Primary enclosure is first candidate (standard RSS <enclosure> wins, or highest-quality media:content)
    const primary = candidates[0];
    // Prefer MP4 then HLS for alternate video streams, tie-breaking by bitrate.
    const alternate = selectPreferredAlternate(candidates, primary.mediaType);
    const contentLinks = withWatchPageLinks(item, extractContentLinks(item, baseUrl), candidates, baseUrl);

    const mediaUrl = primary.url;
    const mimeType = primary.mimeType;
    const fileSizeBytes = primary.fileSizeBytes;

    const epTitle =
      getPlainText(item['itunes:title']) || getPlainText(item.title) || 'Untitled Episode';
    const itemLink = getText(item.link);
    const suppliedGuid = getText(item.guid);
    const guid =
      suppliedGuid ||
      deriveFallbackGuid({
        link: (linkCounts.get(itemLink) ?? 0) === 1 ? itemLink : '',
        title: epTitle,
        pubDate: parsePubDate(item.pubDate || item['dc:date']),
        mediaUrl,
        mediaPathIsShared: (mediaPathCounts.get(stripQueryAndFragment(mediaUrl)) ?? 0) > 1,
        guidByMediaUrl: options.guidByMediaUrl,
      });
    if (seenGuids.has(guid)) continue;
    seenGuids.add(guid);
    if (!suppliedGuid) fallbackGuids.add(guid);

    const descriptionHtml =
      getText(item['content:encoded']) ||
      getText(item.description) ||
      getText(item['itunes:summary']) ||
      '';
    const plainDescription = stripHtmlToText(descriptionHtml);
    const parsedDurationMs = parseDurationToMs(getText(item['itunes:duration']));
    const durationMs =
      parsedDurationMs > 0
        ? parsedDurationMs
        : primary.durationSec
          ? Math.round(primary.durationSec * 1000)
          : 0;
    // Keep 0 for missing/unparsable pubDate so undated items never jump to top on every refresh
    const pubDate = parsePubDate(item.pubDate || item['dc:date']);
    const epArtwork = extractImageUrl(item, baseUrl) || undefined;
    // The GUID above reads the link as written, so a stored episode keeps its identity.
    const epLink = feedUrlText(getText(item.link)) || undefined;

    const seasonNum = parseInt(getText(item['itunes:season']), 10);
    const episodeNum = parseInt(getText(item['itunes:episode']), 10);
    const rawEpType = getText(item['itunes:episodeType']).toLowerCase();
    const episodeType =
      rawEpType === 'trailer' || rawEpType === 'bonus' || rawEpType === 'full'
        ? rawEpType
        : undefined;

    let chapters = parsePodloveChapters(item);
    if (chapters.length === 0) {
      chapters = extractChaptersFromShowNotes(plainDescription, durationMs);
    }

    const chaptersNode = asArray(item['podcast:chapters'])[0];
    const chaptersUrl = resolveFeedRelativeUrl(getAttr(chaptersNode, 'url'), baseUrl) || undefined;

    const { url: transcriptUrl, type: transcriptType } = selectPreferredTranscript(
      asArray(item['podcast:transcript']),
      baseUrl
    );
    const epValueBlock = parseValueBlockFromNode(item);

    episodes.push({
      id: stableId('ep', `${podcastId}::${guid}`),
      podcastId,
      guid,
      title: epTitle,
      description: plainDescription,
      descriptionHtml: descriptionHtml || undefined,
      pubDate,
      durationMs,
      positionMs: 0,
      mediaUrl,
      mediaType: primary.mediaType,
      mimeType,
      fileSizeBytes,
      alternateMediaUrl: alternate?.url,
      alternateMediaType: alternate?.mediaType,
      alternateMimeType: alternate?.mimeType,
      contentLinks,
      artworkUrl: epArtwork,
      link: epLink,
      season: Number.isFinite(seasonNum) ? seasonNum : undefined,
      episodeNumber: Number.isFinite(episodeNum) ? episodeNum : undefined,
      episodeType,
      explicit: parseExplicit(item['itunes:explicit']),
      isPlayed: false,
      isStarred: false,
      downloadStatus: 'not_downloaded',
      downloadProgress: 0,
      chaptersUrl,
      chapters,
      transcriptUrl,
      transcriptType,
      valueBlock: epValueBlock,
      bookmarks: [],
      addedAt: now,
    });
  }

  return { podcast, episodes, fallbackGuids, newFeedUrl: readNewFeedUrl(channel, feedUrl) };
}

function countItemLinks(items: unknown[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const link = getText((item as Record<string, unknown>).link);
    if (link) counts.set(link, (counts.get(link) ?? 0) + 1);
  }
  return counts;
}

function countMediaPaths(mediaUrls: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const url of mediaUrls) {
    const mediaPath = stripQueryAndFragment(url);
    if (mediaPath) counts.set(mediaPath, (counts.get(mediaPath) ?? 0) + 1);
  }
  return counts;
}

function readNewFeedUrl(channel: Record<string, unknown>, feedUrl: string): string | undefined {
  const raw = feedUrlText(getText(channel['itunes:new-feed-url']));
  if (!/^https?:\/\//i.test(raw)) return undefined;
  const next = normalizeFeedUrl(raw);
  return next !== normalizeFeedUrl(feedUrl) ? next : undefined;
}

function parseAtomFeed(
  feed: Record<string, unknown>,
  feedUrl: string,
  podcastId: string,
  options: ParseFeedOptions = {}
): ParsedFeedResult {
  const now = Date.now();
  const baseUrl = options.baseUrl ?? feedUrl;
  const title = getPlainText(feed.title) || 'Untitled Podcast';
  const authorObj = asArray(feed.author)[0] as Record<string, unknown> | undefined;
  const author =
    getPlainText(authorObj?.name) || getPlainText(feed['itunes:author']) || '';
  const description = stripHtmlToText(getText(feed.subtitle) || '');
  const artworkUrl = extractImageUrl(feed, baseUrl);

  let link: string | undefined;
  for (const l of asArray(feed.link)) {
    const rel = getAttr(l, 'rel');
    const href = feedUrlText(getAttr(l, 'href'));
    if (href && (!rel || rel === 'alternate')) {
      link = href;
      break;
    }
  }

  const podcast: Podcast = {
    id: podcastId,
    feedUrl,
    title,
    author,
    description,
    artworkUrl,
    link,
    categories: [],
    explicit: parseExplicit(feed['itunes:explicit']),
    lastRefreshedAt: now,
    subscribedAt: now,
    updatedAt: 0,
    valueBlock: parseValueBlockFromNode(feed),
    settings: { ...DEFAULT_PODCAST_SETTINGS },
  };

  const episodes: Episode[] = [];
  const seenGuids = new Set<string>();
  const fallbackGuids = new Set<string>();
  const entries = asArray(feed.entry).filter(
    (e): e is Record<string, unknown> => Boolean(e) && typeof e === 'object'
  );
  const mediaPathCounts = countMediaPaths(
    entries.map((e) => readAtomEnclosure(e, baseUrl)?.mediaUrl ?? '')
  );

  for (const entry of entries) {
    const enclosure = readAtomEnclosure(entry, baseUrl);
    if (!enclosure) continue;
    const { mediaUrl, mimeType, fileSizeBytes } = enclosure;

    const epTitle = getPlainText(entry.title) || 'Untitled Episode';
    const suppliedGuid = getText(entry.id);
    const guid =
      suppliedGuid ||
      deriveFallbackGuid({
        link: '',
        title: epTitle,
        pubDate: parsePubDate(entry.published || entry.updated),
        mediaUrl,
        mediaPathIsShared: (mediaPathCounts.get(stripQueryAndFragment(mediaUrl)) ?? 0) > 1,
        guidByMediaUrl: options.guidByMediaUrl,
      });
    if (seenGuids.has(guid)) continue;
    seenGuids.add(guid);
    if (!suppliedGuid) fallbackGuids.add(guid);

    const descriptionHtml = getText(entry.content) || getText(entry.summary) || '';
    const plainDescription = stripHtmlToText(descriptionHtml);
    const pubDate = parsePubDate(entry.published || entry.updated);
    const durationMs = parseDurationToMs(getText(entry['itunes:duration']));
    const chapters = extractChaptersFromShowNotes(plainDescription, durationMs);
    const { url: atomTranscriptUrl, type: atomTranscriptType } =
      selectPreferredTranscript(asArray(entry['podcast:transcript']), baseUrl);
    const atomMediaType = detectMediaType(mimeType, mediaUrl);
    const atomCandidates = collectMediaCandidates(entry, baseUrl);
    const atomAlternate = selectPreferredAlternate(atomCandidates, atomMediaType);
    const atomContentLinks = withWatchPageLinks(
      entry,
      extractContentLinks(entry, baseUrl),
      atomCandidates,
      baseUrl
    );

    episodes.push({
      id: stableId('ep', `${podcastId}::${guid}`),
      podcastId,
      guid,
      title: epTitle,
      description: plainDescription,
      descriptionHtml: descriptionHtml || undefined,
      pubDate,
      durationMs,
      positionMs: 0,
      mediaUrl,
      mediaType: atomMediaType,
      mimeType,
      fileSizeBytes,
      alternateMediaUrl: atomAlternate?.url,
      alternateMediaType: atomAlternate?.mediaType,
      alternateMimeType: atomAlternate?.mimeType,
      contentLinks: atomContentLinks,
      artworkUrl: extractImageUrl(entry, baseUrl) || undefined,
      link: readAtomEntryLink(entry, baseUrl),
      isPlayed: false,
      isStarred: false,
      downloadStatus: 'not_downloaded',
      downloadProgress: 0,
      chapters,
      transcriptUrl: atomTranscriptUrl,
      transcriptType: atomTranscriptType,
      valueBlock: parseValueBlockFromNode(entry),
      bookmarks: [],
      addedAt: now,
    });
  }

  return { podcast, episodes, fallbackGuids };
}

/**
 * The entry's web page: its first `<link>` with no rel or rel="alternate", resolved against the
 * feed. Watch Video ranks it as an RSS item's `<link>`, and the server reads the same link
 * (notes-server `readItemLink`), so both pick the same video.
 */
function readAtomEntryLink(entry: Record<string, unknown>, baseUrl: string): string | undefined {
  const page = asArray(entry.link).find((l) => {
    const rel = getAttr(l, 'rel').toLowerCase();
    return !rel || rel === 'alternate';
  });
  const resolved = page ? resolveFeedRelativeUrl(getAttr(page, 'href'), baseUrl) : '';
  return /^https?:\/\//i.test(resolved) ? resolved : undefined;
}

interface AtomEnclosure {
  mediaUrl: string;
  mimeType: string;
  fileSizeBytes: number;
}

function readAtomEnclosure(
  entry: Record<string, unknown>,
  baseUrl: string
): AtomEnclosure | null {
  for (const l of asArray(entry.link)) {
    if (getAttr(l, 'rel') !== 'enclosure') continue;
    const resolved = resolveFeedRelativeUrl(getAttr(l, 'href'), baseUrl);
    if (!resolved || !/^https?:\/\//i.test(resolved)) continue;
    const len = parseInt(getAttr(l, 'length'), 10);
    return {
      mediaUrl: resolved,
      mimeType: getAttr(l, 'type') || 'audio/mpeg',
      fileSizeBytes: Number.isFinite(len) && len > 0 ? len : 0,
    };
  }
  return null;
}

function selectPreferredTranscript(
  nodes: unknown[],
  feedUrl: string
): { url?: string; type?: string } {
  const valid: Array<{ url: string; type?: string }> = [];
  for (const node of nodes) {
    const raw = getAttr(node, 'url');
    if (!raw) continue;
    const resolved = resolveFeedRelativeUrl(raw, feedUrl);
    if (!resolved || !/^https?:\/\//i.test(resolved)) continue;
    valid.push({
      url: resolved,
      type: getAttr(node, 'type') || undefined,
    });
  }
  if (valid.length === 0) return {};
  const preferred =
    valid.find((t) => {
      const tp = (t.type ?? '').toLowerCase();
      return (
        tp.includes('srt') ||
        tp.includes('subrip') ||
        tp.includes('vtt') ||
        tp.includes('json')
      );
    }) ?? valid[0];
  return preferred;
}

export function parsePodcastFeedXml(
  xml: string,
  feedUrl: string,
  existingPodcastId?: string,
  options: ParseFeedOptions = {}
): ParsedFeedResult {
  const cleanFeedUrl = normalizeFeedUrl(feedUrl);
  // Preserves case-sensitive path & query auth tokens in podcast identity
  const podcastId = existingPodcastId ?? stableId('pod', cleanFeedUrl);
  const parsed = xmlParser.parse(xml) as Record<string, unknown>;

  if (parsed.rss && typeof parsed.rss === 'object') {
    const rss = parsed.rss as Record<string, unknown>;
    const channel = asArray(rss.channel)[0] as Record<string, unknown> | undefined;
    if (channel) {
      return parseRssFeed(channel, cleanFeedUrl, podcastId, options);
    }
  }

  if (parsed['rdf:RDF'] && typeof parsed['rdf:RDF'] === 'object') {
    const rdf = parsed['rdf:RDF'] as Record<string, unknown>;
    const channel = (rdf.channel as Record<string, unknown>) ?? {};
    return parseRssFeed({ ...channel, item: rdf.item }, cleanFeedUrl, podcastId, options);
  }

  if (parsed.feed && typeof parsed.feed === 'object') {
    return parseAtomFeed(
      parsed.feed as Record<string, unknown>,
      cleanFeedUrl,
      podcastId,
      options
    );
  }

  throw new Error(
    'Unsupported or invalid podcast feed format (expected RSS 2.0 or Atom XML).'
  );
}

const BYTES_PER_MB = 1024 * 1024;
const CHAPTERS_TIMEOUT_MS = 12_000;
const TRANSCRIPT_TIMEOUT_MS = 15_000;
const MAX_CHAPTERS_BYTES = 2 * BYTES_PER_MB;

function abortRejection(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const fail = () => reject(new Error('Request aborted'));
    if (signal.aborted) fail();
    else signal.addEventListener('abort', fail, { once: true });
  });
}

/**
 * Reads a body with a byte cap while it streams, so a huge feed without Content-Length
 * is stopped before it is fully buffered.
 */
export async function readBodyTextWithLimit(response: Response, maxBytes: number): Promise<string> {
  const tooLarge = () =>
    new Error(`Response exceeds safe size limit (${Math.round(maxBytes / BYTES_PER_MB)} MB).`);
  const declared = parseInt(response.headers.get('content-length') ?? '0', 10);
  if (Number.isFinite(declared) && declared > maxBytes) {
    response.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (text.length > maxBytes) throw tooLarge();
    return text;
  }
  const decoder = new TextDecoder();
  let received = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      reader.cancel().catch(() => {});
      throw tooLarge();
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

// Expo fetch exposes manual redirects on both platforms. Validate before each GET
// and share the original abort signal, including when the server changes hosts.
async function fetchPublicFeed(url: string, init: RequestInit) {
  let next = url;
  let allowHttp = new URL(url).protocol === 'http:';
  for (let hop = 0; hop <= 8; hop++) {
    if (!canLoadPreviewFeed(next, allowHttp)) break;
    allowHttp = new URL(next).protocol === 'http:';
    const res = await fetch(next, { ...init, redirect: 'manual', credentials: 'omit' });
    if (res.url && !canLoadPreviewFeed(res.url, allowHttp)) {
      res.body?.cancel().catch(() => {});
      break;
    }
    if (![301, 302, 303, 307, 308].includes(res.status)) return res;
    res.body?.cancel().catch(() => {});
    const location = res.headers.get('location');
    if (!location) break;
    next = new URL(location, next).href;
  }
  throw new Error('Could not load a public feed at this address.');
}

/**
 * One deadline for headers AND body: fetch resolves on headers, so a timeout that ends
 * there lets a trickling body hang a refresh forever. Only 2xx bodies are read.
 */
export async function fetchTextWithDeadline(
  url: string,
  init: RequestInit,
  options: { timeoutMs: number; maxBytes: number; signal?: AbortSignal; publicPreview?: boolean }
): Promise<{ response: Response; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  const onExternalAbort = () => controller.abort();
  if (options.signal?.aborted) controller.abort();
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });
  const run = async () => {
    const request = { ...init, signal: controller.signal };
    const response = options.publicPreview
      ? await fetchPublicFeed(url, request)
      : await fetch(url, request);
    if (!response.ok) {
      // Error and 304 bodies are never read; release the connection.
      response.body?.cancel().catch(() => {});
      return { response, text: '' };
    }
    return { response, text: await readBodyTextWithLimit(response, options.maxBytes) };
  };
  const work = run();
  // The race may settle on the abort first; the late rejection of `work` is expected.
  work.catch(() => {});
  try {
    return await Promise.race([work, abortRejection(controller.signal)]);
  } catch (err) {
    if (controller.signal.aborted && !options.signal?.aborted) {
      throw new Error(`Request timed out after ${Math.round(options.timeoutMs / 1000)}s`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onExternalAbort);
    // A body read that failed (size cap, bad stream) must not keep the connection open
    // with no deadline left; after a full read this is a no-op.
    controller.abort();
  }
}

export async function fetchAndParseFeed(
  feedUrl: string,
  options: FetchFeedOptions = {}
): Promise<FetchFeedResult> {
  if (options.publicPreview && (!canLoadPreviewFeed(feedUrl, true) || options.username || options.password)) {
    throw new Error('Could not load a public feed at this address.');
  }
  const extracted = extractCredentialsFromUrl(feedUrl);
  const normalizedUrl = extracted.cleanUrl;
  const username = options.username ?? extracted.username;
  const password = options.password ?? extracted.password;

  if (!/^https?:\/\//i.test(normalizedUrl)) {
    throw new Error('Feed URL must start with http:// or https://');
  }

  // Never transmit HTTP Basic Auth credentials over cleartext HTTP
  if (username && !normalizedUrl.startsWith('https://')) {
    throw new Error('Password-protected feeds require HTTPS.');
  }

  const headers: Record<string, string> = {
    Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*',
    'User-Agent': 'SprucePodcastPlayer/1.0',
  };

  const authHeader = buildBasicAuthHeader(username, password);
  if (authHeader) {
    headers.Authorization = authHeader;
  }
  if (options.etag) {
    headers['If-None-Match'] = options.etag;
  }
  if (options.lastModified) {
    headers['If-Modified-Since'] = options.lastModified;
  }

  const { response, text: xml } = await fetchTextWithDeadline(
    normalizedUrl,
    { method: 'GET', headers },
    {
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxBytes: MAX_FEED_BYTES,
      publicPreview: options.publicPreview,
      signal: options.signal,
    }
  );

  if (response.status === 304) {
    return {
      notModified: true,
      etag: options.etag,
      lastModified: options.lastModified,
    };
  }

  if (response.status === 401 || response.status === 403) {
    throw new Error(
      `Authentication required (HTTP ${response.status}). Check feed username and password.`
    );
  }

  if (!response.ok) {
    throw new Error(`Failed to fetch feed (HTTP ${response.status})`);
  }

  // Relative links resolve against the URL that served the feed after redirects.
  const servedUrl = response.url && /^https?:\/\//i.test(response.url) ? response.url : undefined;
  const parsed = parsePodcastFeedXml(xml, normalizedUrl, options.existingPodcastId, {
    baseUrl: servedUrl,
    guidByMediaUrl: options.guidByMediaUrl,
  });

  const etag = response.headers.get('etag') ?? undefined;
  const lastModified = response.headers.get('last-modified') ?? undefined;
  parsed.podcast.etag = etag;
  parsed.podcast.lastModified = lastModified;
  if (username) {
    parsed.podcast.settings.username = username;
    parsed.podcast.settings.hasPassword = Boolean(password);
  }

  return {
    notModified: false,
    etag,
    lastModified,
    parsed,
  };
}

export async function fetchExternalChapters(
  url: string,
  signal?: AbortSignal
): Promise<Chapter[]> {
  try {
    const { response, text } = await fetchTextWithDeadline(
      url,
      // Expo's fetch sends its shared cookie jar unless told not to.
      { headers: { Accept: 'application/json+chapters, application/json' }, credentials: 'omit' },
      { timeoutMs: CHAPTERS_TIMEOUT_MS, maxBytes: MAX_CHAPTERS_BYTES, signal }
    );
    if (!response.ok) return [];
    return parsePodcasting20JsonChapters(JSON.parse(text));
  } catch {
    return [];
  }
}

export async function fetchTranscriptCues(
  url: string,
  mimeType?: string,
  signal?: AbortSignal
): Promise<TranscriptCue[]> {
  const { response, text } = await fetchTextWithDeadline(
    url,
    { method: 'GET' },
    { timeoutMs: TRANSCRIPT_TIMEOUT_MS, maxBytes: MAX_TRANSCRIPT_BYTES, signal }
  );
  if (!response.ok) {
    throw new Error(`Could not load transcript (HTTP ${response.status})`);
  }
  return parseTranscript(text, mimeType ?? response.headers.get('content-type') ?? undefined);
}

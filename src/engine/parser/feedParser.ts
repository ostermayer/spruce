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
  MediaType,
  Podcast,
  TranscriptCue,
} from '../../models/types';
import {
  buildBasicAuthHeader,
  extractCredentialsFromUrl,
  normalizeFeedUrl,
  parseDurationToMs,
  stableId,
  stripHtmlToText,
} from '../utils/formatters';
import { parseValueBlockFromNode } from '../v4v/value4value';

export interface ParsedFeedResult {
  podcast: Podcast;
  episodes: Episode[];
}

export interface FetchFeedOptions {
  username?: string;
  password?: string;
  etag?: string;
  lastModified?: string;
  existingPodcastId?: string;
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

function resolveFeedRelativeUrl(rawUrl: string, baseFeedUrl: string): string {
  const trimmed = rawUrl.trim();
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

function extractImageUrl(node: Record<string, unknown>, baseFeedUrl = ''): string {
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
      href: getAttr(ch, 'href') || undefined,
      imageUrl: getAttr(ch, 'image') || undefined,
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
      imageUrl: typeof entry.img === 'string' ? entry.img : undefined,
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
  podcastId: string
): ParsedFeedResult {
  const now = Date.now();
  const title = getText(channel.title) || 'Untitled Podcast';
  const author =
    getText(channel['itunes:author']) ||
    getText(channel['dc:creator']) ||
    getText(channel.managingEditor) ||
    '';
  const rawDesc =
    getText(channel['content:encoded']) ||
    getText(channel.description) ||
    getText(channel['itunes:summary']);
  const description = stripHtmlToText(rawDesc);
  const artworkUrl = extractImageUrl(channel, feedUrl);
  const link = getText(channel.link);
  const language = getText(channel.language) || undefined;
  const explicit = parseExplicit(channel['itunes:explicit']);

  const categories: string[] = [];
  for (const cat of asArray(channel['itunes:category'])) {
    const catName = getAttr(cat, 'text') || getText(cat);
    if (catName && !categories.includes(catName)) categories.push(catName);
  }
  for (const cat of asArray(channel.category)) {
    const catName = getText(cat);
    if (catName && !categories.includes(catName)) categories.push(catName);
  }

  const fundingNode = asArray(channel['podcast:funding'])[0];
  const fundingUrl = getAttr(fundingNode, 'url') || undefined;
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
    updatedAt: now,
    fundingUrl,
    fundingLabel,
    valueBlock,
    settings: { ...DEFAULT_PODCAST_SETTINGS },
  };

  const rawItems = asArray(channel.item);
  const episodes: Episode[] = [];
  const seenGuids = new Set<string>();

  for (const rawItem of rawItems) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const item = rawItem as Record<string, unknown>;

    const candidates = collectMediaCandidates(item, feedUrl);
    if (candidates.length === 0) continue;

    // Primary enclosure is first candidate (standard RSS <enclosure> wins, or highest-quality media:content)
    const primary = candidates[0];
    // If feed also supplies an alternate media type (e.g., Video alongside Audio via Podcasting 2.0 alternateEnclosure),
    // capture the highest-bitrate alternate variant so the player can seamlessly toggle Video <-> Audio!
    const oppositeType: MediaType = primary.mediaType === 'audio' ? 'video' : 'audio';
    const alternateCandidates = candidates
      .filter((c) => c.mediaType === oppositeType)
      .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));
    const alternate = alternateCandidates[0];

    const mediaUrl = primary.url;
    const mimeType = primary.mimeType;
    const fileSizeBytes = primary.fileSizeBytes;

    const epTitle =
      getText(item['itunes:title']) || getText(item.title) || 'Untitled Episode';
    const guid =
      getText(item.guid) || mediaUrl || getText(item.link) || `${podcastId}:${epTitle}`;
    if (seenGuids.has(guid)) continue;
    seenGuids.add(guid);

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
    const epArtwork = extractImageUrl(item, feedUrl) || undefined;
    const epLink = getText(item.link) || undefined;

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
    const chaptersUrl = getAttr(chaptersNode, 'url') || undefined;

    const { url: transcriptUrl, type: transcriptType } = selectPreferredTranscript(
      asArray(item['podcast:transcript']),
      feedUrl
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

  return { podcast, episodes };
}

function parseAtomFeed(
  feed: Record<string, unknown>,
  feedUrl: string,
  podcastId: string
): ParsedFeedResult {
  const now = Date.now();
  const title = getText(feed.title) || 'Untitled Podcast';
  const authorObj = asArray(feed.author)[0] as Record<string, unknown> | undefined;
  const author =
    getText(authorObj?.name) || getText(feed['itunes:author']) || '';
  const description = stripHtmlToText(getText(feed.subtitle) || '');
  const artworkUrl = extractImageUrl(feed, feedUrl);

  let link: string | undefined;
  for (const l of asArray(feed.link)) {
    const rel = getAttr(l, 'rel');
    const href = getAttr(l, 'href');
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
    updatedAt: now,
    valueBlock: parseValueBlockFromNode(feed),
    settings: { ...DEFAULT_PODCAST_SETTINGS },
  };

  const episodes: Episode[] = [];
  const seenGuids = new Set<string>();

  for (const rawEntry of asArray(feed.entry)) {
    if (!rawEntry || typeof rawEntry !== 'object') continue;
    const entry = rawEntry as Record<string, unknown>;

    let mediaUrl = '';
    let mimeType = 'audio/mpeg';
    let fileSizeBytes = 0;

    for (const l of asArray(entry.link)) {
      if (getAttr(l, 'rel') === 'enclosure') {
        const resolved = resolveFeedRelativeUrl(getAttr(l, 'href'), feedUrl);
        if (!resolved || !/^https?:\/\//i.test(resolved)) continue;
        mediaUrl = resolved;
        mimeType = getAttr(l, 'type') || mimeType;
        const len = parseInt(getAttr(l, 'length'), 10);
        if (Number.isFinite(len) && len > 0) fileSizeBytes = len;
        break;
      }
    }

    if (!mediaUrl) continue;

    const epTitle = getText(entry.title) || 'Untitled Episode';
    const guid = getText(entry.id) || mediaUrl;
    if (seenGuids.has(guid)) continue;
    seenGuids.add(guid);

    const descriptionHtml = getText(entry.content) || getText(entry.summary) || '';
    const plainDescription = stripHtmlToText(descriptionHtml);
    const pubDate = parsePubDate(entry.published || entry.updated);
    const durationMs = parseDurationToMs(getText(entry['itunes:duration']));
    const chapters = extractChaptersFromShowNotes(plainDescription, durationMs);
    const { url: atomTranscriptUrl, type: atomTranscriptType } =
      selectPreferredTranscript(asArray(entry['podcast:transcript']), feedUrl);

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
      mediaType: detectMediaType(mimeType, mediaUrl),
      mimeType,
      fileSizeBytes,
      artworkUrl: extractImageUrl(entry, feedUrl) || undefined,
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

  return { podcast, episodes };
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
  existingPodcastId?: string
): ParsedFeedResult {
  const cleanFeedUrl = normalizeFeedUrl(feedUrl);
  // Preserves case-sensitive path & query auth tokens in podcast identity
  const podcastId = existingPodcastId ?? stableId('pod', cleanFeedUrl);
  const parsed = xmlParser.parse(xml) as Record<string, unknown>;

  if (parsed.rss && typeof parsed.rss === 'object') {
    const rss = parsed.rss as Record<string, unknown>;
    const channel = asArray(rss.channel)[0] as Record<string, unknown> | undefined;
    if (channel) {
      return parseRssFeed(channel, cleanFeedUrl, podcastId);
    }
  }

  if (parsed['rdf:RDF'] && typeof parsed['rdf:RDF'] === 'object') {
    const rdf = parsed['rdf:RDF'] as Record<string, unknown>;
    const channel = (rdf.channel as Record<string, unknown>) ?? {};
    return parseRssFeed({ ...channel, item: rdf.item }, cleanFeedUrl, podcastId);
  }

  if (parsed.feed && typeof parsed.feed === 'object') {
    return parseAtomFeed(parsed.feed as Record<string, unknown>, cleanFeedUrl, podcastId);
  }

  throw new Error(
    'Unsupported or invalid podcast feed format (expected RSS 2.0 or Atom XML).'
  );
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  externalSignal?: AbortSignal
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (controller.signal.aborted && !externalSignal?.aborted) {
      throw new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

export async function fetchAndParseFeed(
  feedUrl: string,
  options: FetchFeedOptions = {}
): Promise<FetchFeedResult> {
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
    'User-Agent': 'SprucePodcastPlayer/1.0 (AntennaPod-Engine)',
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

  const response = await fetchWithTimeout(
    normalizedUrl,
    { method: 'GET', headers },
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    options.signal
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

  const contentLength = parseInt(response.headers.get('content-length') ?? '0', 10);
  if (Number.isFinite(contentLength) && contentLength > MAX_FEED_BYTES) {
    throw new Error('Feed XML exceeds safe size limit (12 MB).');
  }

  const xml = await response.text();
  if (xml.length > MAX_FEED_BYTES) {
    throw new Error('Feed XML exceeds safe size limit (12 MB).');
  }

  const parsed = parsePodcastFeedXml(xml, normalizedUrl, options.existingPodcastId);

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
    const res = await fetchWithTimeout(
      url,
      { headers: { Accept: 'application/json+chapters, application/json' } },
      12_000,
      signal
    );
    if (!res.ok) return [];
    const text = await res.text();
    if (text.length > 2 * 1024 * 1024) return [];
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
  const res = await fetchWithTimeout(url, { method: 'GET' }, 15_000, signal);
  if (!res.ok) {
    throw new Error(`Could not load transcript (HTTP ${res.status})`);
  }
  const text = await res.text();
  if (text.length > MAX_TRANSCRIPT_BYTES) {
    throw new Error('Transcript file exceeds maximum supported size (5 MB).');
  }
  return parseTranscript(text, mimeType ?? res.headers.get('content-type') ?? undefined);
}

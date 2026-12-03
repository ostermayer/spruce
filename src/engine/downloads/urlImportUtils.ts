/**
 * Pure Direct-URL Media Import validation & metadata inference helpers.
 * Zero React Native / Expo imports so 100% unit-testable in Node.
 */

import { MediaType } from '../../models/types';
import { isHlsStreamUrl } from './networkPolicy';

const AUDIO_EXT_TO_MIME: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.m4b': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.flac': 'audio/flac',
};

const VIDEO_EXT_TO_MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/x-m4v',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
};

const MIME_TO_EXT: Record<string, string> = {
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/aac': '.aac',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/opus': '.opus',
  'audio/flac': '.flac',
  'video/mp4': '.mp4',
  'video/x-m4v': '.m4v',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'video/x-matroska': '.mkv',
};

export function validateDirectMediaUrl(rawUrl: string): {
  valid: boolean;
  normalizedUrl?: string;
  error?: string;
} {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { valid: false, error: 'Please enter a direct audio or video URL.' };
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return {
      valid: false,
      error: 'URL must start with https:// or http://.',
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: 'That does not look like a valid URL.' };
  }
  if (!parsed.hostname) {
    return { valid: false, error: 'URL must include a valid domain name.' };
  }
  if (isHlsStreamUrl(trimmed)) {
    return {
      valid: false,
      error:
        'Adaptive streaming playlists (.m3u8 / .mpd) cannot be imported as a single offline file. Paste a direct MP3, M4A, or MP4 file URL.',
    };
  }
  return { valid: true, normalizedUrl: parsed.toString() };
}

/**
 * Parses filename from HTTP `Content-Disposition` (supports RFC 5987 `filename*=` and `filename=`).
 */
export function extractFilenameFromContentDisposition(
  header: string | null | undefined
): string | null {
  if (!header) return null;
  // RFC 5987 filename*=UTF-8''encoded%20name.mp3
  const starMatch = header.match(/filename\*\s*=\s*(?:UTF-8''|utf-8''|)([^;\r\n]+)/i);
  if (starMatch && starMatch[1]) {
    const raw = starMatch[1].trim().replace(/^"|"$/g, '');
    try {
      const decoded = decodeURIComponent(raw).trim();
      if (decoded) return sanitizeFilename(decoded);
    } catch {
      if (raw) return sanitizeFilename(raw);
    }
  }
  // Standard filename="episode.mp3" or filename=episode.mp3
  const plainMatch = header.match(/filename\s*=\s*(?:"([^"]+)"|([^;\r\n]+))/i);
  const candidate = (plainMatch?.[1] || plainMatch?.[2] || '').trim();
  return candidate ? sanitizeFilename(candidate) : null;
}

function sanitizeFilename(name: string): string {
  // Strip any directory traversal components
  const leaf = name.split(/[/\\]/).pop() || name;
  return leaf.trim();
}

function extractFilenameFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1] || '';
    if (!last) return '';
    try {
      return sanitizeFilename(decodeURIComponent(last));
    } catch {
      return sanitizeFilename(last);
    }
  } catch {
    return '';
  }
}

function extractKnownExtension(name: string): string | null {
  const lower = name.toLowerCase();
  const match = lower.match(/\.(mp3|m4a|m4b|aac|wav|ogg|opus|flac|mp4|m4v|mov|webm|mkv)$/);
  return match ? `.${match[1]}` : null;
}

export function cleanMediaTitleFromFilename(filename: string): string {
  const withoutExt = filename.replace(/\.[^.]{1,6}$/, '');
  const spaced = withoutExt.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return spaced || 'Imported Media';
}

export function normalizeContentType(contentType: string | null | undefined): string {
  if (!contentType) return '';
  return contentType.split(';')[0].trim().toLowerCase();
}

/**
 * Validates HTTP response status and Content-Type to cleanly reject HTML error/login pages.
 */
export function validateDownloadedMediaHeaders(params: {
  status: number;
  contentType?: string | null;
  url: string;
  contentDisposition?: string | null;
}): { ok: boolean; error?: string } {
  if (params.status < 200 || params.status >= 300) {
    return {
      ok: false,
      error: `Server returned HTTP ${params.status}. Check that the link is public and directly downloadable.`,
    };
  }
  const mime = normalizeContentType(params.contentType);
  if (mime && isHlsStreamUrl(params.url, mime)) {
    return {
      ok: false,
      error:
        'That URL points to an HLS/DASH stream playlist, not a downloadable audio or video file.',
    };
  }
  if (mime) {
    if (mime === 'text/html' || mime === 'application/xhtml+xml') {
      return {
        ok: false,
        error:
          'That URL returned a web page (HTML), not an audio or video file. Paste a direct link to an MP3, M4A, or MP4 file.',
      };
    }
    const isAllowedMediaMime =
      mime.startsWith('audio/') ||
      mime.startsWith('video/') ||
      mime === 'application/ogg' ||
      mime === 'application/octet-stream' ||
      mime === 'binary/octet-stream';
    if (!isAllowedMediaMime) {
      return {
        ok: false,
        error: `That URL returned "${mime}" instead of a playable audio or video file.`,
      };
    }
  }
  return { ok: true };
}

/**
 * Sniffs the leading bytes of a downloaded file to reject disguised HTML error pages
 * when a server omits Content-Type or returns application/octet-stream.
 */
export function looksLikeHtmlDocument(leadingText: string): boolean {
  const sample = leadingText.trimStart().slice(0, 256).toLowerCase();
  return (
    sample.startsWith('<!doctype html') ||
    sample.startsWith('<html') ||
    sample.startsWith('<head') ||
    (sample.startsWith('<?xml') && sample.includes('<html'))
  );
}

/**
 * Infers final title, file extension, MIME type, and audio vs video mediaType
 * from custom title, Content-Disposition, URL path, and Content-Type.
 */
export function inferImportedMediaMetadata(params: {
  url: string;
  customTitle?: string;
  contentDisposition?: string | null;
  contentType?: string | null;
}): {
  title: string;
  filename: string;
  extension: string;
  mimeType: string;
  mediaType: MediaType;
} {
  const mime = normalizeContentType(params.contentType);
  const cdFilename = extractFilenameFromContentDisposition(params.contentDisposition);
  const urlFilename = extractFilenameFromUrl(params.url);
  const bestFilename = cdFilename || urlFilename;

  const extFromName =
    extractKnownExtension(cdFilename || '') || extractKnownExtension(urlFilename || '');
  const extFromMime = MIME_TO_EXT[mime] || null;
  const extension = extFromName || extFromMime || (mime.startsWith('video/') ? '.mp4' : '.mp3');

  let mediaType: MediaType = 'audio';
  if (mime.startsWith('audio/')) {
    mediaType = 'audio';
  } else if (mime.startsWith('video/')) {
    mediaType = 'video';
  } else if (VIDEO_EXT_TO_MIME[extension]) {
    mediaType = 'video';
  }

  const resolvedMime =
    (mime.startsWith('audio/') || mime.startsWith('video/') ? mime : '') ||
    AUDIO_EXT_TO_MIME[extension] ||
    VIDEO_EXT_TO_MIME[extension] ||
    (mediaType === 'video' ? 'video/mp4' : 'audio/mpeg');

  const custom = params.customTitle?.trim();
  const title = custom || (bestFilename ? cleanMediaTitleFromFilename(bestFilename) : 'Imported Media');
  const filename = bestFilename || `${title.toLowerCase().replace(/[^a-z0-9]+/g, '_')}${extension}`;

  return {
    title,
    filename,
    extension,
    mimeType: resolvedMime,
    mediaType,
  };
}

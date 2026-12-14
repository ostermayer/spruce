/**
 * Builds and validates stateless `https://spruceapp.fm/clip#<base64url>` share links.
 * Pure and dependency-free (zero React Native / Expo imports) so it runs identically
 * on device and in Node tests, matching `website/clip/clip-codec.js` byte-for-byte.
 */

import { Episode, Podcast } from '../../models/types';
import { classifyFeedPrivacy, FeedAuthSettings } from '../discovery/feedPrivacy';
import { isFeedEpisodeGuid } from '../parser/episodeGuid';
import { isPublicHostname } from '../utils/publicHost';
import {
  isValidLnAddress,
  isValidNodeAddress,
  resolveEffectiveValueBlock,
} from '../v4v/value4value';
import { isRestoredCopy } from './archiveIdentity';
import { ARCHIVE_PLAYBACK_PODCAST_ID, isArchivePlaybackEpisode } from './archivePlayback';
import {
  EpisodeNote,
  formatTimestampSec,
  isPrivateNoteSource,
  isSameFeedSubscription,
  NoteAudioClip,
  validateClipWindow,
} from './notesModel';

export const SHARE_CLIP_BASE_URL = 'https://spruceapp.fm/clip';
export const SHARE_CLIP_SCHEMA_VERSION = 1;
export const SHARE_CLIP_MAX_FRAGMENT_LENGTH = 2048;
export const SHARE_CLIP_MAX_DECODED_BYTES = 1536;
const MAX_AUDIO_URL_CHARS = 700;
const MAX_FEED_URL_CHARS = 500;
const MAX_ARTWORK_URL_CHARS = 500;
const MAX_GUID_CHARS = 256;
const MAX_TITLE_CHARS = 240;
const MAX_SHOW_CHARS = 180;
const MAX_EPISODE_DURATION_SEC = 86400;
const MIN_TRIMMED_TITLE_CHARS = 24;

const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;
const PRIVATE_MEDIA_HOSTS = ['patreon.com', 'memberful.com', 'supercast.com', 'supportingcast.fm'];
/** Query keys that carry a subscriber's access (signed CDN links, tokens), read decoded. */
const PRIVATE_MEDIA_QUERY_KEYS = new Set([
  'token', 'auth', 'secret', 'key', 'pass', 'password', 'apikey', 'api_key', 'sig',
  'signature', 'hmac', 'hash', 'expires', 'access_token', 'jwt', 'session', 'credential',
  'x-amz-signature', 'x-amz-credential', 'x-amz-security-token', 'x-goog-signature',
  'x-goog-credential', 'policy', 'key-pair-id',
]);
const PRIVATE_PATH_SEGMENT = 'private';
const SPRUCE_HOST = 'spruceapp.fm';
/** Spruce's own Notes and Archive addresses (an Archive copy's audio) never go in a link. */
const SPRUCE_NOTES_API_PATH = '/api/notes/';
const ARCHIVE_ID_PREFIX = 'archive:';
const HIGH_SURROGATE_MIN = 0xd800;
const HIGH_SURROGATE_MAX = 0xdbff;

export interface ShareClipPayload {
  v: number;
  a: string;
  s: number;
  e: number;
  t: string;
  p: string;
  i?: string;
  f: string;
  g: string;
  d?: number;
  /** Hint that the show accepts zaps; recipients are fetched from the feed, never the link. */
  z?: 1;
}

export interface ShareClipEligibilityInput {
  note: Pick<
    EpisodeNote,
    | 'episodeKey'
    | 'episodeId'
    | 'podcastId'
    | 'podcastTitle'
    | 'episodeTitle'
    | 'artworkUrl'
    | 'feedUrl'
    | 'episodeGuid'
    | 'mediaUrl'
    | 'durationSec'
    | 'authenticatedFeed'
    | 'isPrivateFeed'
  >;
  clip: Pick<NoteAudioClip, 'startSec' | 'endSec'> &
    Partial<Pick<NoteAudioClip, 'quote' | 'title'>>;
  podcast?: Pick<Podcast, 'feedUrl' | 'isImportedMedia' | 'valueBlock'> & {
    settings?: FeedAuthSettings;
  };
  episode?: Pick<Episode, 'id' | 'podcastId' | 'guid' | 'mediaUrl' | 'durationMs' | 'valueBlock'> &
    Partial<Pick<Episode, 'pubDate'>>;
  /** True when the episode is in the listener's Archive (to catch copies aged off their feed). */
  isArchivedCopy?: boolean;
}

function utf8ToBytes(text: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = ((cp - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (cp < 0x80) {
      out.push(cp);
    } else if (cp < 0x800) {
      out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f)
      );
    }
  }
  return new Uint8Array(out);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    out += BASE64URL_ALPHABET[b0 >> 2];
    out += BASE64URL_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)];
    if (has1) out += BASE64URL_ALPHABET[((b1 & 15) << 2) | (b2 >> 6)];
    if (has2) out += BASE64URL_ALPHABET[b2 & 63];
  }
  return out;
}

const isOnDomain = (host: string, domain: string): boolean =>
  host === domain || host.endsWith(`.${domain}`);

/** The path as a server reads it (`%72` is `r`, `%2F` a slash), lowercased. */
function decodedLowerPath(pathname: string): string {
  try {
    return decodeURIComponent(pathname).toLowerCase();
  } catch {
    return pathname.toLowerCase();
  }
}

/** True when the address names a membership host, a private path, Spruce's own API, or a token. */
function revealsMediaAccess(parsed: URL): boolean {
  // The shared rule refuses a trailing dot, so `patreon.com.` never passes as another host.
  if (!isPublicHostname(parsed.hostname)) return true;
  const host = parsed.hostname.toLowerCase();
  if (PRIVATE_MEDIA_HOSTS.some((d) => isOnDomain(host, d))) return true;
  const path = decodedLowerPath(parsed.pathname);
  if (path.split('/').includes(PRIVATE_PATH_SEGMENT)) return true;
  if (isOnDomain(host, SPRUCE_HOST) && path.startsWith(SPRUCE_NOTES_API_PATH)) return true;
  return [...parsed.searchParams.keys()].some((k) => PRIVATE_MEDIA_QUERY_KEYS.has(k.toLowerCase()));
}

function isPublicHttpsMediaUrl(raw: string | undefined, maxLen: number): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen || CONTROL_CHAR_PATTERN.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
    return !revealsMediaAccess(parsed);
  } catch {
    return false;
  }
}

function isPublicHttpsFeedUrl(
  raw: string | undefined,
  settings?: FeedAuthSettings
): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_FEED_URL_CHARS || CONTROL_CHAR_PATTERN.test(trimmed)) {
    return false;
  }
  if (!/^https:\/\//i.test(trimmed)) return false;
  if (classifyFeedPrivacy(trimmed, settings) !== null) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' && isPublicHostname(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * `text` cut to at most `maxLen` UTF-16 units (the website's limit) with an ellipsis,
 * never between the two halves of an emoji, which would decode as a broken character.
 */
function truncateLabel(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  let end = maxLen - 1;
  const lastKept = text.charCodeAt(end - 1);
  if (lastKept >= HIGH_SURROGATE_MIN && lastKept <= HIGH_SURROGATE_MAX) end -= 1;
  return `${text.slice(0, end).trimEnd()}…`;
}

function sanitizeLabel(raw: string | undefined, maxLen: number): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  return truncateLabel(cleaned, maxLen);
}

/**
 * The library show and episode only when they are the note's own subscription and episode:
 * the library also matches a note by its audio address, which a syndicating show can share,
 * and that show's feed, guid or recipients must never go into this clip's link.
 */
function ownLibraryContext(input: ShareClipEligibilityInput): ShareClipEligibilityInput {
  const { note, podcast, episode } = input;
  if (!podcast || !isSameFeedSubscription(podcast.feedUrl, note.feedUrl)) {
    return { ...input, podcast: undefined, episode: undefined };
  }
  const guid = note.episodeGuid.trim();
  const isOwnEpisode =
    episode !== undefined &&
    ((note.episodeId !== undefined && episode.id === note.episodeId) ||
      (episode.guid || episode.id).trim() === guid);
  return { ...input, episode: isOwnEpisode ? episode : undefined };
}

function isArchiveOnlyNote(input: ShareClipEligibilityInput): boolean {
  const { note, episode, isArchivedCopy } = input;
  if (isRestoredCopy({ guid: note.episodeGuid })) return true;
  if (note.podcastId === ARCHIVE_PLAYBACK_PODCAST_ID) return true;
  if (note.episodeId?.startsWith(ARCHIVE_ID_PREFIX)) return true;
  if (episode && (isRestoredCopy(episode) || isArchivePlaybackEpisode(episode))) return true;
  if (isArchivedCopy && !episode) return true;
  return false;
}

function hasValidClipValueBlock(
  episode?: ShareClipEligibilityInput['episode'],
  podcast?: ShareClipEligibilityInput['podcast']
): boolean {
  const block = resolveEffectiveValueBlock(episode?.valueBlock, podcast?.valueBlock);
  if (!block) return false;
  return block.recipients.some((r) => {
    if (!Number.isFinite(r.split) || r.split <= 0) return false;
    if (r.type === 'lnaddress') return isValidLnAddress(r.address);
    if (r.type === 'node') return isValidNodeAddress(r.address);
    return false;
  });
}

function resolveSharePayload(rawInput: ShareClipEligibilityInput): ShareClipPayload | null {
  const input = ownLibraryContext(rawInput);
  const { note, clip, podcast, episode } = input;
  if (note.authenticatedFeed || note.isPrivateFeed || isPrivateNoteSource(note)) return null;
  // The raw match still counts here: a restored Archive copy is found by its archive key.
  if (podcast?.isImportedMedia || isArchiveOnlyNote(input) || isArchiveOnlyNote(rawInput)) return null;
  if (podcast && !isPublicHttpsFeedUrl(podcast.feedUrl, podcast.settings)) return null;

  const feedUrl = (podcast?.feedUrl || note.feedUrl).trim();
  if (!isPublicHttpsFeedUrl(feedUrl, podcast?.settings)) return null;
  const audioUrl = (note.mediaUrl || episode?.mediaUrl || '').trim();
  if (!isPublicHttpsMediaUrl(audioUrl, MAX_AUDIO_URL_CHARS)) return null;

  const guid = note.episodeGuid.trim();
  if (!guid || guid.length > MAX_GUID_CHARS || CONTROL_CHAR_PATTERN.test(guid)) return null;
  const episodeTitle = sanitizeLabel(note.episodeTitle, MAX_TITLE_CHARS);
  const showTitle = sanitizeLabel(note.podcastTitle, MAX_SHOW_CHARS);
  if (!episodeTitle || !showTitle) return null;

  const durationSec = resolveDurationSec(note.durationSec, episode?.durationMs);
  const win = validateClipWindow(clip.startSec, clip.endSec, durationSec);
  if (!win || win.endSec > MAX_EPISODE_DURATION_SEC) return null;

  const payload: ShareClipPayload = {
    v: SHARE_CLIP_SCHEMA_VERSION,
    a: audioUrl,
    s: win.startSec,
    e: win.endSec,
    t: episodeTitle,
    p: showTitle,
    f: feedUrl,
    g: guid,
  };
  if (note.artworkUrl && isPublicHttpsMediaUrl(note.artworkUrl, MAX_ARTWORK_URL_CHARS)) {
    payload.i = note.artworkUrl.trim();
  }
  if (durationSec !== undefined) payload.d = durationSec;
  if (canServerFindItem(guid, episode, audioUrl) && hasValidClipValueBlock(episode, podcast)) {
    payload.z = 1;
  }
  return payload;
}

/** The Zap page finds recipients by the feed's own guid; a GUID Spruce made up finds nothing. */
function canServerFindItem(
  guid: string,
  episode: ShareClipEligibilityInput['episode'],
  audioUrl: string
): boolean {
  return isFeedEpisodeGuid({ guid, id: episode?.id, mediaUrl: audioUrl, pubDate: episode?.pubDate });
}

function resolveDurationSec(noteDurSec: number, episodeDurMs?: number): number | undefined {
  const raw =
    Number.isFinite(noteDurSec) && noteDurSec > 0
      ? Math.round(noteDurSec)
      : episodeDurMs && Number.isFinite(episodeDurMs) && episodeDurMs > 0
        ? Math.round(episodeDurMs / 1000)
        : undefined;
  return raw && raw > 0 && raw <= MAX_EPISODE_DURATION_SEC ? raw : undefined;
}

function encodeWithinCap(payload: ShareClipPayload): string | null {
  const tryEncode = (candidate: ShareClipPayload): string | null => {
    const bytes = utf8ToBytes(JSON.stringify(candidate));
    if (bytes.byteLength > SHARE_CLIP_MAX_DECODED_BYTES) return null;
    const encoded = bytesToBase64Url(bytes);
    return encoded.length <= SHARE_CLIP_MAX_FRAGMENT_LENGTH ? encoded : null;
  };
  const direct = tryEncode(payload);
  if (direct) return direct;

  const withoutArt: ShareClipPayload = { ...payload };
  delete withoutArt.i;
  const noArtEncoded = tryEncode(withoutArt);
  if (noArtEncoded) return noArtEncoded;

  const trimmed: ShareClipPayload = {
    ...withoutArt,
    t: sanitizeLabel(withoutArt.t, 80) ?? truncateLabel(withoutArt.t, MIN_TRIMMED_TITLE_CHARS),
    p: sanitizeLabel(withoutArt.p, 60) ?? truncateLabel(withoutArt.p, MIN_TRIMMED_TITLE_CHARS),
  };
  return tryEncode(trimmed);
}

/**
 * Pure eligibility gate for the "Share Link" clip action.
 * Returns false for private/authenticated feeds, imported files, Archive copies whose feed
 * no longer lists them, non-HTTPS feeds/enclosures, invalid ranges, or oversized links.
 */
export function canShareClipLink(input: ShareClipEligibilityInput): boolean {
  return buildShareClipUrl(input) !== null;
}

/** Builds `https://spruceapp.fm/clip#<base64url>` for a public clip, or null if disallowed. */
export function buildShareClipUrl(input: ShareClipEligibilityInput): string | null {
  const payload = resolveSharePayload(input);
  if (!payload) return null;
  const fragment = encodeWithinCap(payload);
  return fragment ? `${SHARE_CLIP_BASE_URL}#${fragment}` : null;
}

/** Builds the system share sheet text containing show/episode, clip range, and clip URL. */
export function buildShareClipMessage(input: ShareClipEligibilityInput): string | null {
  const url = buildShareClipUrl(input);
  if (!url) return null;
  const durationSec = resolveDurationSec(input.note.durationSec, input.episode?.durationMs);
  const win = validateClipWindow(input.clip.startSec, input.clip.endSec, durationSec);
  if (!win) return null;
  const range = `${formatTimestampSec(win.startSec)}–${formatTimestampSec(win.endSec)}`;
  return `${input.note.podcastTitle} — ${input.note.episodeTitle} (${range})\n${url}`;
}

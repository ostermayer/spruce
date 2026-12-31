/**
 * Shape checks for restored backups. Every record is normalized against the app defaults
 * before any restore step runs, so a partial or hand-edited backup can never stop a
 * restore half way (for example on a NOT NULL column) or store a wrong-typed setting.
 */

import {
  DEFAULT_GLOBAL_SETTINGS,
  DEFAULT_OPEN_SCREEN,
  DEFAULT_PODCAST_SETTINGS,
  DefaultOpenScreen,
  EpisodeBookmark,
  GlobalSettings,
  normalizeNullableBoolean,
  Playlist,
  Podcast,
  PodcastOverrideSettings,
} from '../../models/types';
import { normalizeSmartSpeedLevel } from '../playback/smartSpeedProfiles';
import { normalizeTextSizes, type TextSizes } from '../../theme/textScale';
import { DEFAULT_SMART_RULES } from '../playlists/smartPlaylistEngine';
import { normalizeFeedUrl, stableId } from '../utils/formatters';

type JsonRecord = Record<string, unknown>;

/**
 * A show as a backup (JSON or cloud) carries it: a normalized feed URL, no password flag, and
 * no local-only field. `awaitingFirstEpisodes` describes this device's rows only.
 */
export function backupPodcastRecord(podcast: Podcast): Podcast {
  const { awaitingFirstEpisodes, notSubscribed, ...shared } = podcast;
  return {
    ...shared,
    feedUrl: normalizeFeedUrl(podcast.feedUrl),
    settings: { ...podcast.settings, hasPassword: false },
  };
}

const DEFAULT_PLAYLIST_ICON = 'list';
const DEFAULT_PLAYLIST_SORT: Playlist['sortOrder'] = 'newest_first';
/** A stored time later than this past now is a wrong clock or a hand edit. */
export const MAX_TIME_AHEAD_MS = 24 * 60 * 60 * 1000;

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isPrimitive(value: unknown): boolean {
  return ['string', 'number', 'boolean'].includes(typeof value);
}

function matchesDefaultShape(def: unknown, value: unknown): boolean {
  if (def === null) return value === null || isPrimitive(value);
  if (Array.isArray(def)) {
    return (
      Array.isArray(value) &&
      (def.length === 0 || value.every((item) => typeof item === typeof def[0]))
    );
  }
  if (typeof def === 'number') return typeof value === 'number' && Number.isFinite(value);
  return typeof value === typeof def;
}

/**
 * Copies each incoming field whose type matches the default; anything else falls back to
 * the default. Unknown keys survive only as plain primitives (legacy optional flags).
 */
export function normalizeAgainstDefaults<T extends object>(defaults: T, incoming: unknown): T {
  const out: JsonRecord = { ...(defaults as JsonRecord) };
  if (!isRecord(incoming)) return out as T;
  for (const [key, value] of Object.entries(incoming)) {
    const def = (defaults as JsonRecord)[key];
    if (def === undefined) {
      if (isPrimitive(value)) out[key] = value;
    } else if (isRecord(def)) {
      out[key] = normalizeAgainstDefaults(def, value);
    } else if (matchesDefaultShape(def, value)) {
      out[key] = value;
    }
  }
  return out as T;
}

export function normalizeDefaultOpenScreen(raw: unknown): DefaultOpenScreen {
  if (!isRecord(raw)) return { ...DEFAULT_OPEN_SCREEN };
  if (raw.type === 'podcasts') return { type: 'podcasts' };
  if (
    raw.type === 'playlist' &&
    typeof raw.playlistId === 'string' &&
    raw.playlistId.trim().length > 0
  ) {
    return { type: 'playlist', playlistId: raw.playlistId.trim() };
  }
  return { ...DEFAULT_OPEN_SCREEN };
}

/**
 * Settings read from a backup. `textSizes` is there only when the backup has it: a backup
 * from before Text Size leaves this device's sizes as they are (`patchedTextSizes`).
 */
export type RestoredSettings = Omit<GlobalSettings, 'textSizes'> & { textSizes?: TextSizes };

export function normalizeBackupSettings(incoming: unknown): RestoredSettings {
  const normalized = normalizeAgainstDefaults(DEFAULT_GLOBAL_SETTINGS, incoming);
  const rawDefaultOpenScreen = isRecord(incoming) ? incoming.defaultOpenScreen : undefined;
  const rawTextSizes = isRecord(incoming) ? incoming.textSizes : undefined;
  return {
    ...normalized,
    defaultOpenScreen: normalizeDefaultOpenScreen(rawDefaultOpenScreen),
    smartSpeedLevel: normalizeSmartSpeedLevel(normalized.smartSpeedLevel),
    textSizes: rawTextSizes === undefined ? undefined : normalizeTextSizes(rawTextSizes),
    showSkipButtonsOnPlayer:
      typeof normalized.showSkipButtonsOnPlayer === 'boolean'
        ? normalized.showSkipButtonsOnPlayer
        : DEFAULT_GLOBAL_SETTINGS.showSkipButtonsOnPlayer,
  };
}

/** Valid JS Date timestamp range (0 .. 8.64e15 ms) so Intl date formatters never throw. */
const MAX_JS_DATE_MS = 8_640_000_000_000_000;

function isValidTimestamp(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_JS_DATE_MS
  );
}

function timestampOr(value: unknown, fallback: number): number {
  return isValidTimestamp(value) ? value : fallback;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/**
 * A restored show's membership time, kept so an older Pear tombstone cannot remove the show
 * again. Only a finite time above 0, from its subscribe time up to a day past the restore,
 * is kept.
 */
export function restoredPeerSubscribedAt(
  value: unknown,
  subscribedAt: number,
  nowMs: number
): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  return value >= subscribedAt && value <= nowMs + MAX_TIME_AHEAD_MS ? value : undefined;
}

/**
 * A backup record's podcast id as the record listed it (trimmed, non-blank), else undefined.
 * `normalizeBackupPodcast` fills a missing one from the feed, which names the show at that
 * address now, not the backed-up show: only a listed id may say a record is a library show.
 */
export function listedPodcastId(raw: unknown): string | undefined {
  const id = isRecord(raw) ? raw.id : undefined;
  return typeof id === 'string' && id.trim().length > 0 ? id.trim() : undefined;
}

/** A record whose feed address is blank: no show (it could never refresh), so a restore leaves it out. */
export function hasBlankFeedAddress(raw: unknown): boolean {
  return isRecord(raw) && typeof raw.feedUrl === 'string' && !normalizeFeedUrl(raw.feedUrl);
}

/**
 * The settings a restore writes to a show: the backup's, with this device's saved login. A
 * backup from before per-show Smart Speed says nothing about it, so the field is left out and
 * the show keeps the choice it has when the write happens.
 */
export function restoredPodcastSettings(
  backup: PodcastOverrideSettings,
  live: PodcastOverrideSettings | undefined
): PodcastOverrideSettings {
  const settings: PodcastOverrideSettings = {
    ...DEFAULT_PODCAST_SETTINGS,
    ...backup,
    hasPassword: live?.hasPassword ?? false,
  };
  if (backup.smartSpeed === undefined) delete settings.smartSpeed;
  return settings;
}

/**
 * Fills every NOT NULL podcast column; returns null when the title is missing, or the feed
 * URL (a blank one too: a show without an address could never refresh).
 */
export function normalizeBackupPodcast(raw: unknown, nowMs = Date.now()): Podcast | null {
  if (!isRecord(raw) || typeof raw.feedUrl !== 'string' || typeof raw.title !== 'string') {
    return null;
  }
  const feedUrl = raw.feedUrl;
  if (!normalizeFeedUrl(feedUrl)) return null;
  const subscribedAt = timestampOr(raw.subscribedAt, 0);
  const { notSubscribed, restoredPlaylistRefs, ...shared } = raw;
  const normalizedSettings = normalizeAgainstDefaults(DEFAULT_PODCAST_SETTINGS, raw.settings);
  return {
    ...(shared as unknown as Podcast),
    id: listedPodcastId(raw) ?? stableId('pod', normalizeFeedUrl(feedUrl)),
    feedUrl,
    title: raw.title,
    author: stringOr(raw.author, ''),
    description: stringOr(raw.description, ''),
    artworkUrl: stringOr(raw.artworkUrl, ''),
    categories: stringList(raw.categories),
    explicit: raw.explicit === true,
    isImportedMedia: raw.isImportedMedia === true,
    lastRefreshedAt: timestampOr(raw.lastRefreshedAt, 0),
    artworkUpdatedAt: isValidTimestamp(raw.artworkUpdatedAt) ? raw.artworkUpdatedAt : undefined,
    nextRefreshAt: isValidTimestamp(raw.nextRefreshAt) ? raw.nextRefreshAt : undefined,
    subscribedAt,
    peerSubscribedAt: restoredPeerSubscribedAt(raw.peerSubscribedAt, subscribedAt, nowMs),
    updatedAt: timestampOr(raw.updatedAt, 0),
    settings: {
      ...normalizedSettings,
      voiceBoost: normalizeNullableBoolean(normalizedSettings.voiceBoost),
      // Absent stays absent: a backup from before per-show Smart Speed says nothing about it.
      smartSpeed:
        isRecord(raw.settings) && raw.settings.smartSpeed !== undefined
          ? normalizeNullableBoolean(raw.settings.smartSpeed)
          : undefined,
    },
  };
}

/** Fills every NOT NULL playlist column; returns null when the id or name is missing. */
export function normalizeBackupPlaylist(raw: unknown, index: number): Playlist | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.name !== 'string') {
    return null;
  }
  const isSmart = typeof raw.isSmart === 'boolean' ? raw.isSmart : isRecord(raw.rules);
  return {
    id: raw.id,
    name: raw.name,
    icon: stringOr(raw.icon, DEFAULT_PLAYLIST_ICON),
    isSmart,
    isBuiltIn: raw.isBuiltIn === true,
    sortOrder: stringOr(raw.sortOrder, DEFAULT_PLAYLIST_SORT) as Playlist['sortOrder'],
    continuousPlay: typeof raw.continuousPlay === 'boolean' ? raw.continuousPlay : true,
    rules: isSmart ? normalizeAgainstDefaults(DEFAULT_SMART_RULES, raw.rules) : undefined,
    manualEpisodeIds: stringList(raw.manualEpisodeIds),
    displayOrder: numberOr(raw.displayOrder, index),
    createdAt: timestampOr(raw.createdAt, 0),
    updatedAt: timestampOr(raw.updatedAt, 0),
  };
}

function normalizeBookmark(raw: unknown): EpisodeBookmark | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.positionMs !== 'number') {
    return null;
  }
  return {
    id: raw.id,
    episodeId: stringOr(raw.episodeId, ''),
    positionMs: raw.positionMs,
    note: stringOr(raw.note, ''),
    createdAt: timestampOr(raw.createdAt, 0),
  };
}

export interface BackupEpisodeState {
  podcastFeedUrl: string;
  guid: string;
  title?: string;
  positionMs: number;
  durationMs?: number;
  isPlayed: boolean;
  playedAt?: number;
  isStarred: boolean;
  bookmarks: EpisodeBookmark[];
}

/** Returns null when the episode cannot be identified or has no position. */
export function normalizeBackupEpisodeState(raw: unknown): BackupEpisodeState | null {
  if (
    !isRecord(raw) ||
    typeof raw.podcastFeedUrl !== 'string' ||
    typeof raw.guid !== 'string' ||
    typeof raw.positionMs !== 'number' ||
    !Number.isFinite(raw.positionMs)
  ) {
    return null;
  }
  const bookmarks = Array.isArray(raw.bookmarks)
    ? raw.bookmarks.map(normalizeBookmark).filter((b): b is EpisodeBookmark => b !== null)
    : [];
  return {
    podcastFeedUrl: raw.podcastFeedUrl,
    guid: raw.guid,
    title: typeof raw.title === 'string' ? raw.title : undefined,
    positionMs: Math.max(0, raw.positionMs),
    durationMs: typeof raw.durationMs === 'number' ? raw.durationMs : undefined,
    isPlayed: raw.isPlayed === true,
    playedAt: isValidTimestamp(raw.playedAt) ? raw.playedAt : undefined,
    isStarred: raw.isStarred === true,
    bookmarks,
  };
}

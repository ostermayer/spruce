/**
 * AntennaPod-inspired SQLite Persistence Layer (`DBReader` / `DBWriter` pattern).
 * Built on Expo SDK 58 `expo-sqlite` async APIs with:
 *  - Serialized write queue (eliminates concurrent SQLite transaction collisions!)
 *  - Safe `INSERT ... ON CONFLICT(id) DO UPDATE` on `podcasts` (NEVER triggers ON DELETE CASCADE!)
 *  - `PRAGMA user_version` schema migrations
 *  - Targeted narrow UPDATE statements for playback progress, downloads, stars, bookmarks, chapters
 *  - Durable subscription delta outbox & tombstones for P2P / gPodder sync
 */

import * as SQLite from 'expo-sqlite';
import { excludePodcastDatabaseFromICloudBackup } from '../../../modules/pine-system-volume';
import {
  Chapter,
  ChapterSource,
  DEFAULT_GLOBAL_SETTINGS,
  DEFAULT_PODCAST_SETTINGS,
  DiagnosticLogEntry,
  DownloadStatus,
  Episode,
  EpisodeBookmark,
  GlobalSettings,
  ListeningStatEntry,
  normalizeNullableBoolean,
  PendingSubscriptionDelta,
  Playlist,
  Podcast,
  SyncEpisodeAction,
} from '../../models/types';
import { normalizeSmartSpeedLevel } from '../playback/smartSpeedProfiles';
import { parseChapterSource } from '../parser/chapterSource';
import { inlineChaptersForRefresh, refreshedDuration, retainedChapters } from '../parser/refreshedEpisode';
import { parseStoredArchiveProgress, StoredArchiveProgress } from '../notes/archiveProgress';
import type { DirectoryShowIdentity } from '../discovery/showIdentity';
import { readSavedIdentitiesJson } from '../discovery/savedShowIdentities';
import type { FeedListings } from '../discovery/feedListing';
import { createBuiltInPlaylists } from '../playlists/smartPlaylistEngine';
import { normalizeDefaultOpenScreen } from '../sync/backupValidation';
import { normalizeTextSizes } from '../../theme/textScale';
import {
  GPodderPendingAdd,
  parseGPodderPendingAdds,
  serializeGPodderPendingAdds,
} from '../sync/gpodderSync';
import { PendingEpisodeState, prunePendingStates } from '../sync/pendingEpisodeStates';
import {
  parseStoredShowVideoOffsets,
  parseStoredVideoAlignCache,
  parseStoredVideoShowMisses,
  pruneVideoAlignCache,
  pruneVideoShowMisses,
  ShowVideoOffsetsMap,
  VideoAlignCacheMap,
  VideoShowMissMap,
} from '../playback/videoAlignClient';
import { generateUid, normalizeFeedUrl } from '../utils/formatters';

const DB_NAME = 'pine_podcasts.db';
/**
 * An empty list keeps both fields. A replacement carries its own source. An identical
 * list can update its source without losing it on a metadata-only write.
 */
const KEEP_CHAPTERS = `chapters_json = CASE WHEN excluded.chapters_json != '[]' THEN excluded.chapters_json ELSE episodes.chapters_json END,
          chapters_source_json = CASE
            WHEN excluded.chapters_json = '[]' THEN episodes.chapters_source_json
            WHEN excluded.chapters_json = episodes.chapters_json THEN COALESCE(excluded.chapters_source_json, episodes.chapters_source_json)
            ELSE excluded.chapters_source_json END,`;
const SCHEMA_VERSION = 12;
const EMPTY_CHAPTERS: readonly Chapter[] = Object.freeze([]);
const EMPTY_BOOKMARKS: readonly EpisodeBookmark[] = Object.freeze([]);
/** Ends a show's wait for its first episodes; runs in the write that stores them. */
const CLEAR_AWAITING_FIRST_EPISODES =
  'UPDATE podcasts SET awaiting_first_episodes = 0 WHERE id = ?';
// Older builds stamped the revision while inserting, seconds after the parse set added_at.
// The window is kept short: an edit then undo this soon after insert looks untouched.
const INSERT_REVISION_WINDOW_MS = 2 * 60 * 1000;
const GPODDER_PENDING_ADDS_KEY = 'gpodder_pending_adds';
const SMART_SPEED_SAVED_KEY = 'smart_speed_saved_seconds';
const CLOUD_BACKUP_META_KEY = 'cloud_backup_meta';
const V4V_CHECK_CACHE_KEY = 'v4v_check_cache';
const ARCHIVE_PLAYBACK_PROGRESS_KEY = 'archive_playback_progress_v1';
const DIRECTORY_IDENTITIES_KEY = 'directory_show_identities_v1';
const FEED_LISTINGS_KEY = 'feed_listings_v1';
const SHOW_VIDEO_OFFSETS_KEY = 'video_show_offsets_v1';
// v2: answers stored before the shared notes rule (2026-12-16) may name a show's promo.
const VIDEO_ALIGN_CACHE_KEY = 'video_align_cache_v2';
const LEGACY_VIDEO_ALIGN_CACHE_KEY = 'video_align_cache_v1';
const VIDEO_SHOW_MISSES_KEY = 'video_show_miss_v1';
/** The version of the YouTube terms the listener agreed to (`YoutubeNoticeCard`). */
const YOUTUBE_NOTICE_KEY = 'youtube_notice_agreement';
const LOG_PRUNE_BATCH_SIZE = 25;

export interface V4vCheckCache {
  feedCheckedAt: Record<string, number>;
  dirNegativeAt: Record<string, number>;
}

export interface CloudBackupMeta {
  settings?: number | null;
  episodes?: number | null;
  podcasts?: number | null;
  playlists?: number | null;
}

let dbInstance: SQLite.SQLiteDatabase | null = null;
let initPromise: Promise<SQLite.SQLiteDatabase> | null = null;
let logInsertsSincePrune = 0;

// Serialized async mutex for all DB writes & transactions so concurrent feed refreshes
// and playback position ticks can NEVER collide on shared SQLite transaction state.
let writeChain: Promise<unknown> = Promise.resolve();

function runSerialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = writeChain.then(fn, fn);
  writeChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

const CREATE_COLD_REFRESH = `CREATE TABLE IF NOT EXISTS cold_refresh (
  podcast_id TEXT PRIMARY KEY NOT NULL REFERENCES podcasts(id) ON DELETE CASCADE,
  state TEXT NOT NULL
);`;

let connection: Promise<SQLite.SQLiteDatabase> | undefined;

function openLibrary(): Promise<SQLite.SQLiteDatabase> {
  return connection ??= SQLite.openDatabaseAsync(DB_NAME).catch((error) => {
    connection = undefined;
    throw error;
  });
}

async function runMigrations(db: SQLite.SQLiteDatabase): Promise<void> {
  const verRow = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
  let version = verRow?.user_version ?? 0;

  if (version < 1) {
    await db.execAsync(`
      CREATE TABLE IF NOT EXISTS podcasts (
        id TEXT PRIMARY KEY NOT NULL,
        feed_url TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        author TEXT NOT NULL,
        description TEXT NOT NULL,
        artwork_url TEXT NOT NULL,
        link TEXT,
        language TEXT,
        categories_json TEXT NOT NULL,
        explicit INTEGER NOT NULL DEFAULT 0,
        is_imported_media INTEGER NOT NULL DEFAULT 0,
        not_subscribed INTEGER NOT NULL DEFAULT 0,
        last_refreshed_at INTEGER NOT NULL,
        artwork_updated_at INTEGER,
        next_refresh_at INTEGER,
        consecutive_errors INTEGER NOT NULL DEFAULT 0,
        estimated_cadence_ms INTEGER,
        subscribed_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL DEFAULT 0,
        etag TEXT,
        last_modified TEXT,
        funding_url TEXT,
        funding_label TEXT,
        value_json TEXT,
        settings_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS episodes (
        id TEXT PRIMARY KEY NOT NULL,
        podcast_id TEXT NOT NULL,
        guid TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        description_html TEXT,
        pub_date INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        position_ms INTEGER NOT NULL DEFAULT 0,
        media_url TEXT NOT NULL,
        media_type TEXT NOT NULL DEFAULT 'audio',
        mime_type TEXT NOT NULL DEFAULT 'audio/mpeg',
        file_size_bytes INTEGER NOT NULL DEFAULT 0,
        alternate_media_url TEXT,
        alternate_media_type TEXT,
        alternate_mime_type TEXT,
        content_links_json TEXT,
        artwork_url TEXT,
        link TEXT,
        season INTEGER,
        episode_number INTEGER,
        episode_type TEXT,
        explicit INTEGER NOT NULL DEFAULT 0,
        is_played INTEGER NOT NULL DEFAULT 0,
        played_at INTEGER,
        is_starred INTEGER NOT NULL DEFAULT 0,
        download_status TEXT NOT NULL DEFAULT 'not_downloaded',
        download_progress REAL NOT NULL DEFAULT 0,
        downloaded_automatically INTEGER NOT NULL DEFAULT 0,
        local_file_uri TEXT,
        downloaded_at INTEGER,
        download_error TEXT,
        chapters_url TEXT,
        chapters_json TEXT NOT NULL DEFAULT '[]',
        transcript_url TEXT,
        transcript_type TEXT,
        value_json TEXT,
        bookmarks_json TEXT NOT NULL DEFAULT '[]',
        is_archived INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0,
        added_at INTEGER NOT NULL,
        FOREIGN KEY (podcast_id) REFERENCES podcasts(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_episodes_podcast_pub
        ON episodes(podcast_id, pub_date DESC, added_at DESC);

      CREATE TABLE IF NOT EXISTS playlists (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        icon TEXT NOT NULL,
        is_smart INTEGER NOT NULL DEFAULT 1,
        is_built_in INTEGER NOT NULL DEFAULT 0,
        sort_order TEXT NOT NULL,
        continuous_play INTEGER NOT NULL DEFAULT 1,
        rules_json TEXT,
        manual_episode_ids_json TEXT NOT NULL DEFAULT '[]',
        display_order INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kv_store (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sync_actions (
        id TEXT PRIMARY KEY NOT NULL,
        podcast_url TEXT NOT NULL,
        episode_url TEXT NOT NULL,
        guid TEXT,
        action TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        started INTEGER,
        position INTEGER,
        total INTEGER,
        synced INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS subscription_deltas (
        feed_url TEXT PRIMARY KEY NOT NULL,
        op TEXT NOT NULL,
        timestamp INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS listening_stats (
        podcast_id TEXT PRIMARY KEY NOT NULL,
        total_listened_seconds INTEGER NOT NULL DEFAULT 0,
        episodes_completed INTEGER NOT NULL DEFAULT 0,
        last_listened_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS diagnostic_logs (
        id TEXT PRIMARY KEY NOT NULL,
        timestamp INTEGER NOT NULL,
        level TEXT NOT NULL,
        category TEXT NOT NULL,
        message TEXT NOT NULL
      );

      PRAGMA user_version = 4;
    `);
    version = 4;
  }

  const tryAlter = async (sql: string) => {
    try {
      await db.execAsync(sql);
    } catch (err) {
      const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
      if (!msg.includes('duplicate column')) {
        throw err;
      }
    }
  };

  if (version < 2) {
    // Upgrade v1 installs cleanly without data loss; only ignore duplicate-column errors
    await tryAlter('ALTER TABLE podcasts ADD COLUMN next_refresh_at INTEGER');
    await tryAlter(
      'ALTER TABLE podcasts ADD COLUMN consecutive_errors INTEGER NOT NULL DEFAULT 0'
    );
    await tryAlter('ALTER TABLE podcasts ADD COLUMN estimated_cadence_ms INTEGER');
    await tryAlter(
      'ALTER TABLE podcasts ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0'
    );
    await tryAlter(
      'ALTER TABLE episodes ADD COLUMN downloaded_automatically INTEGER NOT NULL DEFAULT 0'
    );
    await tryAlter(
      'ALTER TABLE episodes ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0'
    );
    await db.execAsync(`
      CREATE TABLE IF NOT EXISTS subscription_deltas (
        feed_url TEXT PRIMARY KEY NOT NULL,
        op TEXT NOT NULL,
        timestamp INTEGER NOT NULL
      );
      PRAGMA user_version = 2;
    `);
    version = 2;
  }

  if (version < 3) {
    await tryAlter('ALTER TABLE podcasts ADD COLUMN artwork_updated_at INTEGER');
    await tryAlter('ALTER TABLE episodes ADD COLUMN alternate_media_url TEXT');
    await tryAlter('ALTER TABLE episodes ADD COLUMN alternate_media_type TEXT');
    await tryAlter('ALTER TABLE episodes ADD COLUMN alternate_mime_type TEXT');
    await db.execAsync('PRAGMA user_version = 3;');
    version = 3;
  }

  if (version < 4) {
    await tryAlter('ALTER TABLE podcasts ADD COLUMN value_json TEXT');
    await tryAlter('ALTER TABLE episodes ADD COLUMN value_json TEXT');
    await db.execAsync('PRAGMA user_version = 4;');
    version = 4;
  }

  if (version < 5) {
    await migrateToSyncRevisions(db);
    version = 5;
  }

  if (version < 6) {
    // v6: a local-only listener touch (queuing), kept apart from the sync revision.
    await tryAlter(
      'ALTER TABLE episodes ADD COLUMN listener_touched_at INTEGER NOT NULL DEFAULT 0'
    );
    await db.execAsync('PRAGMA user_version = 6;');
    version = 6;
  }

  if (version < 7) {
    // v7: a peer's later re-subscribe is kept apart from this device's backlog line, and a
    // row saved without its episodes is marked until they are stored.
    await tryAlter(
      'ALTER TABLE podcasts ADD COLUMN peer_subscribed_at INTEGER NOT NULL DEFAULT 0'
    );
    await tryAlter(
      'ALTER TABLE podcasts ADD COLUMN awaiting_first_episodes INTEGER NOT NULL DEFAULT 0'
    );
    await db.execAsync('PRAGMA user_version = 7;');
    version = 7;
  }

  if (version < 8) {
    // v8: Podcasting 2.0 <podcast:contentLink> URLs for Watch Video.
    await tryAlter('ALTER TABLE episodes ADD COLUMN content_links_json TEXT');
    await db.execAsync('PRAGMA user_version = 8;');
    version = 8;
  }

  if (version < 10) {
    // v10: the audio embedded chapters were read from (ChapterSource), so other audio re-reads.
    await tryAlter('ALTER TABLE episodes ADD COLUMN chapters_source_json TEXT');
    await db.execAsync('PRAGMA user_version = 10;');
    version = 10;
  }

  if (version < 11) {
    await tryAlter('ALTER TABLE podcasts ADD COLUMN not_subscribed INTEGER NOT NULL DEFAULT 0');
    await db.execAsync('PRAGMA user_version = 11;');
    version = 11;
  }

  if (version < 12) {
    // v12: add missing indexes for startup loadAll sort, cold-refresh per-podcast episode order,
    // pending episode state feed lookups, unsynced sync action scans, and diagnostic log pruning.
    // Drop & rebuild idx_episodes_podcast_pub so v1..v11 databases widen it to include added_at DESC.
    await db.execAsync(`
      DROP INDEX IF EXISTS idx_episodes_podcast_pub;
      CREATE INDEX IF NOT EXISTS idx_episodes_podcast_pub
        ON episodes(podcast_id, pub_date DESC, added_at DESC);
      CREATE INDEX IF NOT EXISTS idx_episodes_pub_added
        ON episodes(pub_date DESC, added_at DESC);
      CREATE INDEX IF NOT EXISTS idx_pending_episode_states_feed_url
        ON pending_episode_states(feed_url);
      CREATE INDEX IF NOT EXISTS idx_sync_actions_synced_ts
        ON sync_actions(synced, timestamp ASC);
      CREATE INDEX IF NOT EXISTS idx_diagnostic_logs_ts
        ON diagnostic_logs(timestamp DESC);
      PRAGMA user_version = 12;
    `);
    version = 12;
  }

  // Recreate the optional cache even when the library is already current.
  if (version <= SCHEMA_VERSION) await db.execAsync(CREATE_COLD_REFRESH);
  if (version < SCHEMA_VERSION) {
    await db.execAsync(`PRAGMA user_version = ${SCHEMA_VERSION};`);
  }
}

/**
 * v5: revision 0 means "never edited by the user". Older builds stamped the insert time
 * as the sync revision, so a fresh device's untouched rows beat real edits from peers.
 * Also adds the table for episode states that wait for their episode to appear.
 */
async function migrateToSyncRevisions(db: SQLite.SQLiteDatabase): Promise<void> {
  await db.execAsync(`
    CREATE TABLE IF NOT EXISTS pending_episode_states (
      key TEXT PRIMARY KEY NOT NULL,
      source TEXT NOT NULL,
      feed_url TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    );
  `);
  await db.runAsync(
    `UPDATE episodes SET updated_at = 0
     WHERE ABS(updated_at - added_at) <= ?
       AND is_played = 0 AND position_ms = 0 AND is_starred = 0 AND bookmarks_json = '[]'`,
    [INSERT_REVISION_WINDOW_MS]
  );
  await db.runAsync('UPDATE podcasts SET updated_at = 0 WHERE updated_at = subscribed_at');
  await db.runAsync(
    'UPDATE playlists SET updated_at = 0 WHERE is_built_in = 1 AND updated_at = created_at'
  );
  await db.execAsync('PRAGMA user_version = 5;');
}

async function getDb(): Promise<SQLite.SQLiteDatabase> {
  if (dbInstance) return dbInstance;
  if (!initPromise) {
    initPromise = (async () => {
      const db = await openLibrary();
      await db.execAsync('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
      await runMigrations(db);
      excludePodcastDatabaseFromICloudBackup();
      dbInstance = db;
      return db;
    })().catch((err) => {
      // Never cache a rejected promise forever
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

interface PodcastRow {
  id: string;
  feed_url: string;
  title: string;
  author: string;
  description: string;
  artwork_url: string;
  link: string | null;
  language: string | null;
  categories_json: string;
  explicit: number;
  is_imported_media: number;
  not_subscribed?: number;
  last_refreshed_at: number;
  artwork_updated_at: number | null;
  next_refresh_at: number | null;
  consecutive_errors: number;
  estimated_cadence_ms: number | null;
  subscribed_at: number;
  peer_subscribed_at: number;
  awaiting_first_episodes?: number;
  updated_at: number;
  etag: string | null;
  last_modified: string | null;
  funding_url: string | null;
  funding_label: string | null;
  value_json: string | null;
  settings_json: string;
}

/** The download columns a feed refresh must keep for a rotated or protected enclosure. */
const DOWNLOAD_STATE_COLUMNS =
  'download_status, download_progress, downloaded_automatically, local_file_uri, downloaded_at, download_error';

interface DownloadStateRow {
  download_status: string;
  download_progress: number;
  downloaded_automatically: number;
  local_file_uri: string | null;
  downloaded_at: number | null;
  download_error: string | null;
}

interface RefreshedEpisodeSnapshotRow extends DownloadStateRow {
  id: string;
  title: string;
  description: string;
  description_html: string | null;
  pub_date: number;
  duration_ms: number;
  media_url: string;
  media_type: Episode['mediaType'];
  mime_type: string;
  file_size_bytes: number;
  alternate_media_url: string | null;
  alternate_media_type: string | null;
  alternate_mime_type: string | null;
  content_links_json: string | null;
  artwork_url: string | null;
  link: string | null;
  season: number | null;
  episode_number: number | null;
  episode_type: string | null;
  explicit: number;
  chapters_url: string | null;
  chapters_json: string;
  chapters_source_json: string | null;
  transcript_url: string | null;
  transcript_type: string | null;
  value_json: string | null;
}

const REFRESHED_EPISODE_COMPARE_COLUMNS =
  `id, title, description, description_html, pub_date, duration_ms, media_url, media_type,
   mime_type, file_size_bytes, alternate_media_url, alternate_media_type, alternate_mime_type,
   content_links_json, artwork_url, link, season, episode_number, episode_type, explicit,
   chapters_url, chapters_json, chapters_source_json, transcript_url, transcript_type, value_json, ${DOWNLOAD_STATE_COLUMNS}`;

/**
 * Returns true if any feed-owned column on `existing` would change under
 * `upsertRefreshedEpisodesBatch`'s `ON CONFLICT(id) DO UPDATE` rules.
 */
export function hasRefreshedEpisodeMetadataChanged(
  existing: RefreshedEpisodeSnapshotRow,
  ep: Episode,
  chaptersJson: string,
  valueJson: string | null,
  sourceJson: string | null
): boolean {
  const sameSource = existing.media_url === ep.mediaUrl && existing.media_type === ep.mediaType;
  if (!sameSource) return true;

  const nextPubDate = ep.pubDate > 0 ? ep.pubDate : existing.pub_date;
  const nextDuration = existing.duration_ms > 0 ? existing.duration_ms : ep.durationMs;
  // The parse is authoritative for the alternate media: a refresh without one clears it.
  const nextAltUrl = ep.alternateMediaUrl ?? null;
  const nextAltType = ep.alternateMediaType ?? null;
  const nextAltMime = ep.alternateMimeType ?? null;
  const nextContentLinksJson =
    ep.contentLinks && ep.contentLinks.length > 0 ? JSON.stringify(ep.contentLinks) : null;
  const nextArtwork =
    ep.artworkUrl && ep.artworkUrl.length > 0 ? ep.artworkUrl : existing.artwork_url;

  return (
    existing.title !== ep.title ||
    existing.description !== ep.description ||
    existing.description_html !== (ep.descriptionHtml ?? null) ||
    existing.pub_date !== nextPubDate ||
    existing.duration_ms !== nextDuration ||
    existing.mime_type !== ep.mimeType ||
    existing.file_size_bytes !== ep.fileSizeBytes ||
    existing.alternate_media_url !== nextAltUrl ||
    existing.alternate_media_type !== nextAltType ||
    existing.alternate_mime_type !== nextAltMime ||
    existing.content_links_json !== nextContentLinksJson ||
    existing.artwork_url !== nextArtwork ||
    existing.link !== (ep.link ?? null) ||
    existing.season !== (ep.season ?? null) ||
    existing.episode_number !== (ep.episodeNumber ?? null) ||
    existing.episode_type !== (ep.episodeType ?? null) ||
    existing.explicit !== (ep.explicit ? 1 : 0) ||
    existing.chapters_url !== (ep.chaptersUrl ?? null) ||
    existing.chapters_json !== chaptersJson ||
    (existing.chapters_source_json ?? null) !== sourceJson ||
    existing.transcript_url !== (ep.transcriptUrl ?? null) ||
    existing.transcript_type !== (ep.transcriptType ?? null) ||
    existing.value_json !== valueJson
  );
}

function sanitizeTimestampMap(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof key === 'string' && key.length > 0 && typeof val === 'number' && Number.isFinite(val) && val > 0) {
      out[key] = val;
    }
  }
  return out;
}

function pickNewerTimestamp(a: number | null | undefined, b: number | null | undefined): number | null {
  const va = typeof a === 'number' && Number.isFinite(a) && a > 0 ? a : null;
  const vb = typeof b === 'number' && Number.isFinite(b) && b > 0 ? b : null;
  if (va !== null && vb !== null) return Math.max(va, vb);
  return va ?? vb;
}

interface EpisodeRow {
  id: string;
  podcast_id: string;
  guid: string;
  title: string;
  description: string;
  description_html: string | null;
  pub_date: number;
  duration_ms: number;
  position_ms: number;
  media_url: string;
  media_type: string;
  mime_type: string;
  file_size_bytes: number;
  alternate_media_url: string | null;
  alternate_media_type: string | null;
  alternate_mime_type: string | null;
  content_links_json: string | null;
  artwork_url: string | null;
  link: string | null;
  season: number | null;
  episode_number: number | null;
  episode_type: string | null;
  explicit: number;
  is_played: number;
  played_at: number | null;
  is_starred: number;
  download_status: string;
  download_progress: number;
  downloaded_automatically: number;
  local_file_uri: string | null;
  downloaded_at: number | null;
  download_error: string | null;
  chapters_url: string | null;
  chapters_json: string;
  chapters_source_json: string | null;
  transcript_url: string | null;
  transcript_type: string | null;
  value_json: string | null;
  bookmarks_json: string;
  is_archived: number;
  updated_at: number;
  listener_touched_at: number;
  added_at: number;
}

interface PlaylistRow {
  id: string;
  name: string;
  icon: string;
  is_smart: number;
  is_built_in: number;
  sort_order: string;
  continuous_play: number;
  rules_json: string | null;
  manual_episode_ids_json: string;
  display_order: number;
  created_at: number;
  updated_at: number;
}

export function mapPodcastRow(row: PodcastRow): Podcast {
  const parsedSettings = safeJsonParse<Record<string, unknown>>(row.settings_json, {});
  // Strip any legacy plaintext password field if migrating from v1
  delete parsedSettings.password;
  return {
    id: row.id,
    feedUrl: row.feed_url,
    title: row.title,
    author: row.author,
    description: row.description,
    artworkUrl: row.artwork_url,
    link: row.link ?? undefined,
    language: row.language ?? undefined,
    categories: safeJsonParse(row.categories_json, []),
    explicit: Boolean(row.explicit),
    isImportedMedia: Boolean(row.is_imported_media),
    notSubscribed: row.not_subscribed === 1 || undefined,
    lastRefreshedAt: row.last_refreshed_at,
    artworkUpdatedAt: row.artwork_updated_at ?? undefined,
    nextRefreshAt: row.next_refresh_at ?? undefined,
    consecutiveErrors: row.consecutive_errors ?? 0,
    estimatedCadenceMs: row.estimated_cadence_ms ?? undefined,
    subscribedAt: row.subscribed_at,
    peerSubscribedAt: row.peer_subscribed_at || undefined,
    awaitingFirstEpisodes: row.awaiting_first_episodes === 1 || undefined,
    updatedAt: row.updated_at,
    etag: row.etag ?? undefined,
    lastModified: row.last_modified ?? undefined,
    fundingUrl: row.funding_url ?? undefined,
    fundingLabel: row.funding_label ?? undefined,
    valueBlock: row.value_json
      ? safeJsonParse<Podcast['valueBlock']>(row.value_json, undefined)
      : undefined,
    settings: {
      ...DEFAULT_PODCAST_SETTINGS,
      ...parsedSettings,
      voiceBoost: normalizeNullableBoolean(parsedSettings.voiceBoost),
      smartSpeed: normalizeNullableBoolean(parsedSettings.smartSpeed),
    },
  };
}

function mapEpisodeRow(row: EpisodeRow): Episode {
  const status =
    row.download_status === 'downloading'
      ? ('queued' as DownloadStatus) // Interrupted download resumes automatically when network permits
      : (row.download_status as DownloadStatus);
  return {
    id: row.id,
    podcastId: row.podcast_id,
    guid: row.guid,
    title: row.title,
    description: row.description,
    descriptionHtml: row.description_html ?? undefined,
    pubDate: row.pub_date,
    durationMs: row.duration_ms,
    positionMs: row.position_ms,
    mediaUrl: row.media_url,
    mediaType: row.media_type === 'video' ? 'video' : 'audio',
    mimeType: row.mime_type,
    fileSizeBytes: row.file_size_bytes,
    alternateMediaUrl: row.alternate_media_url ?? undefined,
    alternateMediaType:
      row.alternate_media_type === 'video'
        ? 'video'
        : row.alternate_media_type === 'audio'
          ? 'audio'
          : undefined,
    alternateMimeType: row.alternate_mime_type ?? undefined,
    contentLinks: row.content_links_json
      ? safeJsonParse<Episode['contentLinks']>(row.content_links_json, undefined)
      : undefined,
    artworkUrl: row.artwork_url ?? undefined,
    link: row.link ?? undefined,
    season: row.season ?? undefined,
    episodeNumber: row.episode_number ?? undefined,
    episodeType: (row.episode_type as Episode['episodeType']) ?? undefined,
    explicit: Boolean(row.explicit),
    isPlayed: Boolean(row.is_played),
    playedAt: row.played_at ?? undefined,
    isStarred: Boolean(row.is_starred),
    downloadStatus: status,
    downloadProgress: status === 'downloaded' ? 1 : 0,
    downloadedAutomatically: Boolean(row.downloaded_automatically),
    localFileUri: row.local_file_uri ?? undefined,
    downloadedAt: row.downloaded_at ?? undefined,
    downloadError: row.download_error ?? undefined,
    chaptersUrl: row.chapters_url ?? undefined,
    chapters:
      !row.chapters_json || row.chapters_json === '[]'
        ? (EMPTY_CHAPTERS as Chapter[])
        : safeJsonParse(row.chapters_json, EMPTY_CHAPTERS as Chapter[]),
    chaptersSource: parseChapterSource(row.chapters_source_json),
    transcriptUrl: row.transcript_url ?? undefined,
    transcriptType: row.transcript_type ?? undefined,
    valueBlock: row.value_json
      ? safeJsonParse<Episode['valueBlock']>(row.value_json, undefined)
      : undefined,
    bookmarks:
      !row.bookmarks_json || row.bookmarks_json === '[]'
        ? (EMPTY_BOOKMARKS as EpisodeBookmark[])
        : safeJsonParse(row.bookmarks_json, EMPTY_BOOKMARKS as EpisodeBookmark[]),
    isArchived: Boolean(row.is_archived),
    updatedAt: row.updated_at,
    listenerTouchedAt: row.listener_touched_at || undefined,
    addedAt: row.added_at,
  };
}

function mapPlaylistRow(row: PlaylistRow): Playlist {
  return {
    id: row.id,
    name: row.name,
    icon: row.icon,
    isSmart: Boolean(row.is_smart),
    isBuiltIn: Boolean(row.is_built_in),
    sortOrder: row.sort_order as Playlist['sortOrder'],
    continuousPlay: Boolean(row.continuous_play),
    rules: row.rules_json ? safeJsonParse(row.rules_json, undefined) : undefined,
    manualEpisodeIds: safeJsonParse(row.manual_episode_ids_json, []),
    displayOrder: row.display_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function readPendingEpisodeStates(db: SQLite.SQLiteDatabase): Promise<PendingEpisodeState[]> {
  const rows = await db.getAllAsync<{ payload_json: string }>(
    'SELECT payload_json FROM pending_episode_states'
  );
  return rows
    .map((r) => safeJsonParse<PendingEpisodeState | null>(r.payload_json, null))
    .filter((p): p is PendingEpisodeState => Boolean(p?.key));
}

export interface ColdCheck {
  libraryRefreshedAt?: number;
  snapshot?: string;
  etag?: string;
  lastModified?: string;
  notified: string[];
  mediaHashes?: Record<string, string>;
  cursor?: number;
}

/** Same connection as the UI. A worker never runs getDb's library migrations. */
export const ColdRefreshDatabase = {
  async ready(): Promise<boolean> {
    const db = await openLibrary();
    const row = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
    if (row?.user_version !== SCHEMA_VERSION) return false;
    await db.execAsync('PRAGMA foreign_keys = ON; ' + CREATE_COLD_REFRESH);
    return true;
  },

  async settings(feedUrl?: string) {
    const db = await openLibrary();
    const row = await db.getFirstAsync<{ value: string }>(
      'SELECT value FROM kv_store WHERE key = ?', ['global_settings']
    );
    const saved = safeJsonParse<Partial<GlobalSettings>>(row?.value, {}) ?? {};
    // Pending subscription adds cannot affect a completed local subscription.
    // Index only pending episode identities from this feed.
    const guids = new Set<string>();
    const media = new Set<string>();
    const feed = feedUrl && normalizeFeedUrl(feedUrl);
    if (feed && await db.getFirstAsync(
      'SELECT 1 FROM pending_episode_states WHERE feed_url = ? LIMIT 1', [feed]
    )) {
      // Apply the store's global gPodder cap before selecting this feed.
      for (const pending of prunePendingStates(await readPendingEpisodeStates(db), Date.now())) {
        if (pending.podcastFeedUrl !== feed) continue;
        if (pending.restore?.guid) guids.add(pending.restore.guid);
        if (saved.gpodder?.enabled === true && pending.action) {
          if (pending.action.guid) guids.add(pending.action.guid);
          if (typeof pending.action.episode === 'string') media.add(normalizeFeedUrl(pending.action.episode));
        }
      }
    }
    return {
      interval: saved.autoRefreshIntervalMinutes ?? DEFAULT_GLOBAL_SETTINGS.autoRefreshIntervalMinutes,
      wifiOnly: saved.wifiOnlyRefresh ?? DEFAULT_GLOBAL_SETTINGS.wifiOnlyRefresh,
      hasPendingState: (ep: Episode) => guids.has(ep.guid) ||
        (media.size > 0 && media.has(normalizeFeedUrl(ep.mediaUrl))),
    };
  },

  async podcasts(id?: string) {
    const db = await openLibrary();
    const rows = id === undefined
      ? await db.getAllAsync<PodcastRow>('SELECT * FROM podcasts')
      : await db.getAllAsync<PodcastRow>('SELECT * FROM podcasts WHERE id = ?', [id]);
    return rows.map(mapPodcastRow);
  },

  async episodes(podcastId: string) {
    const db = await openLibrary();
    // Match loadAll's order when several episodes use the same enclosure.
    return db.getAllAsync<{ id: string; guid: string; media_url: string }>(
      'SELECT id, guid, media_url FROM episodes WHERE podcast_id = ? ORDER BY pub_date DESC, added_at DESC',
      [podcastId]
    );
  },

  async read(podcastId: string) {
    const db = await openLibrary();
    const row = await db.getFirstAsync<{ state: string }>(
      'SELECT state FROM cold_refresh WHERE podcast_id = ?', [podcastId]
    );
    // A damaged row behaves like an empty cache. Keep the exact text for the
    // conditional write so a concurrent repair wins over this reader.
    const raw = row?.state ?? null;
    const state = safeJsonParse<ColdCheck | undefined>(raw, undefined);
    const valid = state && Array.isArray(state.notified) &&
      state.notified.every((id) => typeof id === 'string') &&
      (state.cursor === undefined || (Number.isSafeInteger(state.cursor) && state.cursor >= 0)) &&
      (state.mediaHashes === undefined || (state.mediaHashes !== null &&
        typeof state.mediaHashes === 'object' && !Array.isArray(state.mediaHashes) &&
        Object.values(state.mediaHashes).every((hash) => typeof hash === 'string')));
    return { raw, state: valid ? state : undefined };
  },

  async save(show: Podcast, previousRaw: string | null, state: ColdCheck, signal: AbortSignal) {
    return runSerialized(async () => {
      const db = await openLibrary();
      if (signal.aborted) return false;
      // Compare and swap. A late writer cannot erase a newer reservation or
      // attach its alerts to a replacement subscription with the same ID.
      const result = await db.runAsync(
        `INSERT OR REPLACE INTO cold_refresh (podcast_id, state)
         SELECT id, ? FROM podcasts WHERE id = ? AND subscribed_at = ? AND feed_url = ?
         AND (SELECT state FROM cold_refresh WHERE podcast_id = ?) IS ?`,
        [JSON.stringify(state), show.id, show.subscribedAt, show.feedUrl, show.id, previousRaw]
      );
      return result.changes === 1;
    });
  },
};

type SubscriptionTombstones = {
  unsubscribedFeeds: Record<string, number>;
  deletedPlaylists: Record<string, number>;
  deletedBookmarks?: Record<string, number>;
};

async function upsertPodcastIn(db: SQLite.SQLiteDatabase, podcast: Podcast) {
  await db.runAsync(
    `INSERT INTO podcasts (
      id, feed_url, title, author, description, artwork_url, link, language,
      categories_json, explicit, is_imported_media, not_subscribed, last_refreshed_at, artwork_updated_at,
      next_refresh_at, consecutive_errors, estimated_cadence_ms,
      subscribed_at, peer_subscribed_at, awaiting_first_episodes, updated_at, etag,
      last_modified, funding_url, funding_label, value_json, settings_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      feed_url = excluded.feed_url,
      title = excluded.title,
      author = excluded.author,
      description = excluded.description,
      artwork_url = excluded.artwork_url,
      link = excluded.link,
      language = excluded.language,
      categories_json = excluded.categories_json,
      explicit = excluded.explicit,
      is_imported_media = excluded.is_imported_media,
      last_refreshed_at = excluded.last_refreshed_at,
      artwork_updated_at = excluded.artwork_updated_at,
      next_refresh_at = excluded.next_refresh_at,
      consecutive_errors = excluded.consecutive_errors,
      estimated_cadence_ms = excluded.estimated_cadence_ms,
      updated_at = excluded.updated_at,
      etag = excluded.etag,
      last_modified = excluded.last_modified,
      funding_url = excluded.funding_url,
      funding_label = excluded.funding_label,
      value_json = excluded.value_json,
      settings_json = excluded.settings_json`,
    [
      podcast.id,
      podcast.feedUrl,
      podcast.title,
      podcast.author,
      podcast.description,
      podcast.artworkUrl,
      podcast.link ?? null,
      podcast.language ?? null,
      JSON.stringify(podcast.categories),
      podcast.explicit ? 1 : 0,
      podcast.isImportedMedia ? 1 : 0,
      podcast.notSubscribed ? 1 : 0,
      podcast.lastRefreshedAt,
      podcast.artworkUpdatedAt ?? null,
      podcast.nextRefreshAt ?? null,
      podcast.consecutiveErrors ?? 0,
      podcast.estimatedCadenceMs ?? null,
      podcast.subscribedAt,
      podcast.peerSubscribedAt ?? 0,
      podcast.awaitingFirstEpisodes ? 1 : 0,
      podcast.updatedAt ?? 0,
      podcast.etag ?? null,
      podcast.lastModified ?? null,
      podcast.fundingUrl ?? null,
      podcast.fundingLabel ?? null,
      podcast.valueBlock ? JSON.stringify(podcast.valueBlock) : null,
      JSON.stringify(podcast.settings),
    ]
  );
}

async function saveSyncTombstonesIn(db: SQLite.SQLiteDatabase, tombstones: SubscriptionTombstones) {
  await db.runAsync(
    'INSERT OR REPLACE INTO kv_store (key, value) VALUES (?, ?)',
    ['sync_tombstones', JSON.stringify(tombstones)]
  );
}

async function recordSubscriptionDeltaIn(db: SQLite.SQLiteDatabase, delta: PendingSubscriptionDelta) {
  await db.runAsync(
    `INSERT OR REPLACE INTO subscription_deltas (feed_url, op, timestamp) VALUES (?, ?, ?)`,
    [delta.feedUrl, delta.op, delta.timestamp]
  );
}

// A normal refresh compares before opening a transaction. Promotion already owns one.
async function writeRefreshedEpisodes(
  db: SQLite.SQLiteDatabase, episodes: Episode[], keepIds: ReadonlySet<string> | undefined,
  firstStoreOf?: string, inTransaction = false, playingEpisodeId?: string
) {
  // Load existing feed-owned columns in one query per podcast so unchanged rows
  // skip SQLite writes (and WAL page dirties) completely.
  const existingById = new Map<string, RefreshedEpisodeSnapshotRow>();
  const podcastIds = Array.from(new Set(episodes.map((e) => e.podcastId)));
  for (const podId of podcastIds) {
    const rows = await db.getAllAsync<RefreshedEpisodeSnapshotRow>(
      `SELECT ${REFRESHED_EPISODE_COMPARE_COLUMNS} FROM episodes WHERE podcast_id = ?`,
      [podId]
    );
    for (const row of rows) existingById.set(row.id, row);
  }

  const toWrite: {
    ep: Episode;
    chaptersJson: string;
    sourceJson: string | null;
    valueJson: string | null;
    keptDownload: DownloadStateRow | null;
  }[] = [];
  for (const ep of episodes) {
    // Reads and writes run on the same serialized queue. Compare exactly what we
    // will write, even when the only change is removal of the last inline chapter.
    const existing = existingById.get(ep.id);
    const duration = existing ? refreshedDuration({
      mediaUrl: existing.media_url, mediaType: existing.media_type,
      durationMs: ep.id === playingEpisodeId ? Math.max(ep.durationMs, existing.duration_ms) : existing.duration_ms,
    }, ep) : ep.durationMs;
    const inline = inlineChaptersForRefresh(ep, duration);
    let chaptersJson = JSON.stringify(inline);
    let sourceJson: string | null = null;
    if (existing && !inline.length && existing.chapters_json !== '[]') {
      const source = parseChapterSource(existing.chapters_source_json);
      const keep = retainedChapters(
        source, source ? undefined : safeJsonParse<Chapter[]>(existing.chapters_json, [])?.[0]?.id,
        existing.chapters_url ?? undefined, ep.chaptersUrl
      );
      if (keep) {
        chaptersJson = existing.chapters_json;
        if (keep.chaptersSource) sourceJson = JSON.stringify(keep.chaptersSource);
      }
    }
    const valueJson = ep.valueBlock ? JSON.stringify(ep.valueBlock) : null;
    if (existing && duration === existing.duration_ms && !hasRefreshedEpisodeMetadataChanged(existing, ep, chaptersJson, valueJson, sourceJson)) {
      continue;
    }
    toWrite.push({
      ep: keepIds?.has(ep.id) && existing?.download_status === 'downloaded'
        ? { ...ep, durationMs: duration, fileSizeBytes: existing.file_size_bytes }
        : duration === ep.durationMs ? ep : { ...ep, durationMs: duration },
      chaptersJson,
      sourceJson,
      valueJson,
      keptDownload: keepIds?.has(ep.id) ? (existing ?? null) : null,
    });
  }

  if (toWrite.length === 0) {
    if (firstStoreOf) await db.runAsync(CLEAR_AWAITING_FIRST_EPISODES, [firstStoreOf]);
    return;
  }

  const write = async (txn: SQLite.SQLiteDatabase) => {
    if (firstStoreOf) await txn.runAsync(CLEAR_AWAITING_FIRST_EPISODES, [firstStoreOf]);
    for (const { ep, chaptersJson, sourceJson, valueJson, keptDownload } of toWrite) {
      await txn.runAsync(
        `INSERT INTO episodes (
          id, podcast_id, guid, title, description, description_html, pub_date,
          duration_ms, position_ms, media_url, media_type, mime_type, file_size_bytes,
          alternate_media_url, alternate_media_type, alternate_mime_type, content_links_json,
          artwork_url, link, season, episode_number, episode_type, explicit,
          is_played, played_at, is_starred, download_status, download_progress,
          downloaded_automatically, local_file_uri, downloaded_at, download_error,
          chapters_url, chapters_json, transcript_url, transcript_type, value_json,
          bookmarks_json, is_archived, updated_at, added_at, chapters_source_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          description = excluded.description,
          description_html = excluded.description_html,
          pub_date = CASE WHEN excluded.pub_date > 0 THEN excluded.pub_date ELSE episodes.pub_date END,
          duration_ms = excluded.duration_ms,
          media_url = excluded.media_url,
          media_type = excluded.media_type,
          mime_type = excluded.mime_type,
          file_size_bytes = excluded.file_size_bytes,
          alternate_media_url = excluded.alternate_media_url,
          alternate_media_type = excluded.alternate_media_type,
          alternate_mime_type = excluded.alternate_mime_type,
          content_links_json = excluded.content_links_json,
          artwork_url = COALESCE(NULLIF(excluded.artwork_url, ''), episodes.artwork_url),
          link = excluded.link,
          season = excluded.season,
          episode_number = excluded.episode_number,
          episode_type = excluded.episode_type,
          explicit = excluded.explicit,
          download_status = CASE WHEN episodes.media_url = excluded.media_url AND episodes.media_type = excluded.media_type THEN episodes.download_status ELSE 'not_downloaded' END,
          download_progress = CASE WHEN episodes.media_url = excluded.media_url AND episodes.media_type = excluded.media_type THEN episodes.download_progress ELSE 0 END,
          downloaded_automatically = CASE WHEN episodes.media_url = excluded.media_url AND episodes.media_type = excluded.media_type THEN episodes.downloaded_automatically ELSE 0 END,
          local_file_uri = CASE WHEN episodes.media_url = excluded.media_url AND episodes.media_type = excluded.media_type THEN episodes.local_file_uri ELSE NULL END,
          downloaded_at = CASE WHEN episodes.media_url = excluded.media_url AND episodes.media_type = excluded.media_type THEN episodes.downloaded_at ELSE NULL END,
          download_error = CASE WHEN episodes.media_url = excluded.media_url AND episodes.media_type = excluded.media_type THEN episodes.download_error ELSE NULL END,
          chapters_url = excluded.chapters_url,
          chapters_json = excluded.chapters_json,
          chapters_source_json = excluded.chapters_source_json,
          transcript_url = excluded.transcript_url,
          transcript_type = excluded.transcript_type,
          value_json = excluded.value_json`,
        [
          ep.id,
          ep.podcastId,
          ep.guid,
          ep.title,
          ep.description,
          ep.descriptionHtml ?? null,
          ep.pubDate,
          ep.durationMs,
          ep.positionMs,
          ep.mediaUrl,
          ep.mediaType,
          ep.mimeType,
          ep.fileSizeBytes,
          ep.alternateMediaUrl ?? null,
          ep.alternateMediaType ?? null,
          ep.alternateMimeType ?? null,
          ep.contentLinks && ep.contentLinks.length > 0
            ? JSON.stringify(ep.contentLinks)
            : null,
          ep.artworkUrl ?? null,
          ep.link ?? null,
          ep.season ?? null,
          ep.episodeNumber ?? null,
          ep.episodeType ?? null,
          ep.explicit ? 1 : 0,
          ep.isPlayed ? 1 : 0,
          ep.playedAt ?? null,
          ep.isStarred ? 1 : 0,
          ep.downloadStatus,
          ep.downloadProgress,
          ep.downloadedAutomatically ? 1 : 0,
          ep.localFileUri ?? null,
          ep.downloadedAt ?? null,
          ep.downloadError ?? null,
          ep.chaptersUrl ?? null,
          chaptersJson,
          ep.transcriptUrl ?? null,
          ep.transcriptType ?? null,
          valueJson,
          JSON.stringify(ep.bookmarks),
          ep.isArchived ? 1 : 0,
          ep.updatedAt ?? 0,
          ep.addedAt,
          sourceJson,
        ]
      );
      if (keptDownload) {
        await txn.runAsync(
          `UPDATE episodes SET download_status = ?, download_progress = ?,
            downloaded_automatically = ?, local_file_uri = ?, downloaded_at = ?,
            download_error = ? WHERE id = ?`,
          [
            keptDownload.download_status,
            keptDownload.download_progress,
            keptDownload.downloaded_automatically,
            keptDownload.local_file_uri,
            keptDownload.downloaded_at,
            keptDownload.download_error,
            ep.id,
          ]
        );
      }
    }
  };
  if (inTransaction) await write(db);
  else await db.withExclusiveTransactionAsync(write);
}

export const PineDatabase = {
  async loadAll(): Promise<{
    podcasts: Podcast[];
    episodes: Episode[];
    playlists: Playlist[];
    settings: GlobalSettings;
    smartSpeedSavedSeconds: number;
    v4vCheckCache: V4vCheckCache;
    deferredSubscriptions: unknown;
    stats: Record<string, ListeningStatEntry>;
    syncActions: SyncEpisodeAction[];
    subscriptionDeltas: PendingSubscriptionDelta[];
    tombstones: {
      unsubscribedFeeds: Record<string, number>;
      deletedPlaylists: Record<string, number>;
      deletedBookmarks?: Record<string, number>;
    };
    logs: DiagnosticLogEntry[];
    lastEpisodeId: string | null;
    lastQueueIds: string[];
    lastPlaylistId: string | null;
    /** Raw saved queue edits; the store validates them against the library. */
    lastQueueEdits: unknown;
    /** Raw saved run ids (passed with Next, appended by the fallback); validated by the store. */
    lastPassedIds: unknown;
    lastFallbackIds: unknown;
    /** Raw saved flag: Loop Lists wrapped the saved queue. */
    lastQueueWrapped: unknown;
  }> {
    const db = await getDb();

    const podcastRows = await db.getAllAsync<PodcastRow>(
      'SELECT * FROM podcasts ORDER BY subscribed_at DESC'
    );
    const episodeRows = await db.getAllAsync<EpisodeRow>(
      'SELECT * FROM episodes ORDER BY pub_date DESC, added_at DESC'
    );
    let playlistRows = await db.getAllAsync<PlaylistRow>(
      'SELECT * FROM playlists ORDER BY display_order ASC'
    );

    // Ensure all built-in Downcast smart playlists exist (especially default "Unplayed" at the top!)
    const builtIns = createBuiltInPlaylists();
    const existingPlIds = new Set(playlistRows.map((r) => r.id));
    const missingBuiltIns = builtIns.filter((b) => !existingPlIds.has(b.id));
    if (missingBuiltIns.length > 0) {
      const minOrder = playlistRows.reduce(
        (min, r) => Math.min(min, r.display_order),
        0
      );
      for (const pl of missingBuiltIns) {
        // If backfilling `pl_unplayed` on an upgraded install, guarantee it lands first.
        // Revision 0: a default built-in must never beat another device's edits.
        const toInsert =
          pl.id === 'pl_unplayed' && playlistRows.length > 0
            ? { ...pl, displayOrder: minOrder - 1 }
            : pl;
        await this.upsertPlaylist({ ...toInsert, updatedAt: 0 });
      }
      playlistRows = await db.getAllAsync<PlaylistRow>(
        'SELECT * FROM playlists ORDER BY display_order ASC'
      );
    }

    const kvRows = await db.getAllAsync<{ key: string; value: string }>(
      `SELECT key, value FROM kv_store WHERE key IN (?, ?, ?, ?, ?, ?, ?)`,
      [
        'global_settings',
        'playback_session',
        'sync_tombstones',
        SMART_SPEED_SAVED_KEY,
        CLOUD_BACKUP_META_KEY,
        V4V_CHECK_CACHE_KEY,
        'deferred_subscriptions',
      ]
    );
    const kvByKey = new Map<string, string>();
    for (const r of kvRows) kvByKey.set(r.key, r.value);

    const parsedSettings = safeJsonParse<Partial<GlobalSettings>>(
      kvByKey.get('global_settings'),
      {}
    );
    const parsedCloudMeta = safeJsonParse<CloudBackupMeta>(
      kvByKey.get(CLOUD_BACKUP_META_KEY),
      {}
    );
    const rawSavedSec = kvByKey.get(SMART_SPEED_SAVED_KEY);
    const parsedSavedSec = rawSavedSec !== undefined ? Number(rawSavedSec) : NaN;
    const rawV4vCache = safeJsonParse<{ feedCheckedAt?: unknown; dirNegativeAt?: unknown }>(
      kvByKey.get(V4V_CHECK_CACHE_KEY),
      {}
    );
    const v4vCheckCache: V4vCheckCache = {
      feedCheckedAt: sanitizeTimestampMap(rawV4vCache.feedCheckedAt),
      dirNegativeAt: sanitizeTimestampMap(rawV4vCache.dirNegativeAt),
    };

    // Ensure every installation has a unique persistent random deviceId
    const pearDeviceId =
      parsedSettings.pearSync?.deviceId || generateUid('pine_dev');
    const gpodderDeviceId =
      parsedSettings.gpodder?.deviceId || `pine-${pearDeviceId.slice(-8)}`;

    const normalizedSmartSkipMode =
      parsedSettings.smartSkipMode === 'auto' ||
      parsedSettings.smartSkipMode === 'manual' ||
      parsedSettings.smartSkipMode === 'off'
        ? parsedSettings.smartSkipMode
        : typeof parsedSettings.smartSkip === 'boolean'
          ? parsedSettings.smartSkip
            ? 'auto'
            : 'off'
          : DEFAULT_GLOBAL_SETTINGS.smartSkipMode;

    const settings: GlobalSettings = {
      ...DEFAULT_GLOBAL_SETTINGS,
      ...parsedSettings,
      defaultOpenScreen: normalizeDefaultOpenScreen(parsedSettings.defaultOpenScreen),
      smartSkipMode: normalizedSmartSkipMode,
      smartSpeedLevel: normalizeSmartSpeedLevel(parsedSettings.smartSpeedLevel),
      // Installs from before Text Size have none: 100% everywhere.
      textSizes: normalizeTextSizes(parsedSettings.textSizes),
      cloudBackup: {
        settings: {
          ...DEFAULT_GLOBAL_SETTINGS.cloudBackup.settings,
          ...(parsedSettings.cloudBackup?.settings ?? {}),
          lastBackedUpAt: pickNewerTimestamp(
            parsedSettings.cloudBackup?.settings?.lastBackedUpAt,
            parsedCloudMeta.settings
          ),
        },
        episodes: {
          ...DEFAULT_GLOBAL_SETTINGS.cloudBackup.episodes,
          ...(parsedSettings.cloudBackup?.episodes ?? {}),
          lastBackedUpAt: pickNewerTimestamp(
            parsedSettings.cloudBackup?.episodes?.lastBackedUpAt,
            parsedCloudMeta.episodes
          ),
        },
        podcasts: {
          ...DEFAULT_GLOBAL_SETTINGS.cloudBackup.podcasts,
          ...(parsedSettings.cloudBackup?.podcasts ?? {}),
          lastBackedUpAt: pickNewerTimestamp(
            parsedSettings.cloudBackup?.podcasts?.lastBackedUpAt,
            parsedCloudMeta.podcasts
          ),
        },
        playlists: {
          ...DEFAULT_GLOBAL_SETTINGS.cloudBackup.playlists,
          ...(parsedSettings.cloudBackup?.playlists ?? {}),
          lastBackedUpAt: pickNewerTimestamp(
            parsedSettings.cloudBackup?.playlists?.lastBackedUpAt,
            parsedCloudMeta.playlists
          ),
        },
      },
      pearSync: {
        ...DEFAULT_GLOBAL_SETTINGS.pearSync,
        ...(parsedSettings.pearSync ?? {}),
        deviceId: pearDeviceId,
      },
      gpodder: {
        ...DEFAULT_GLOBAL_SETTINGS.gpodder,
        ...(parsedSettings.gpodder ?? {}),
        deviceId: gpodderDeviceId,
      },
    };

    if (!parsedSettings.pearSync?.deviceId || !parsedSettings.gpodder?.deviceId) {
      await this.saveSettings(settings);
    }

    const smartSpeedSavedSeconds =
      Number.isFinite(parsedSavedSec) && parsedSavedSec >= 0
        ? Math.round(parsedSavedSec)
        : Math.max(0, Math.round(settings.smartSpeedSavedSeconds || 0));

    const playbackSession = safeJsonParse<{
      lastEpisodeId?: string | null;
      lastQueueIds?: string[];
      lastPlaylistId?: string | null;
      queueEdits?: unknown;
      passedIds?: unknown;
      fallbackIds?: unknown;
      wrapped?: unknown;
    }>(kvByKey.get('playback_session'), {});

    const tombstones = safeJsonParse<{
      unsubscribedFeeds: Record<string, number>;
      deletedPlaylists: Record<string, number>;
      deletedBookmarks?: Record<string, number>;
    }>(kvByKey.get('sync_tombstones'), {
      unsubscribedFeeds: {},
      deletedPlaylists: {},
      deletedBookmarks: {},
    });

    const statRows = await db.getAllAsync<{
      podcast_id: string;
      total_listened_seconds: number;
      episodes_completed: number;
      last_listened_at: number;
    }>('SELECT * FROM listening_stats');

    const stats: Record<string, ListeningStatEntry> = {};
    for (const s of statRows) {
      stats[s.podcast_id] = {
        podcastId: s.podcast_id,
        totalListenedSeconds: s.total_listened_seconds,
        episodesCompleted: s.episodes_completed,
        lastListenedAt: s.last_listened_at,
      };
    }

    const syncRows = await db.getAllAsync<{
      id: string;
      podcast_url: string;
      episode_url: string;
      guid: string | null;
      action: string;
      timestamp: string;
      started: number | null;
      position: number | null;
      total: number | null;
      synced: number;
    }>('SELECT * FROM sync_actions WHERE synced = 0 ORDER BY timestamp ASC, rowid ASC');

    const syncActions: SyncEpisodeAction[] = syncRows.map((r) => ({
      id: r.id,
      podcastUrl: r.podcast_url,
      episodeUrl: r.episode_url,
      guid: r.guid ?? undefined,
      action: r.action as SyncEpisodeAction['action'],
      timestamp: r.timestamp,
      started: r.started ?? undefined,
      position: r.position ?? undefined,
      total: r.total ?? undefined,
      synced: Boolean(r.synced),
    }));

    const deltaRows = await db.getAllAsync<{
      feed_url: string;
      op: string;
      timestamp: number;
    }>('SELECT * FROM subscription_deltas ORDER BY timestamp ASC');
    const subscriptionDeltas: PendingSubscriptionDelta[] = deltaRows.map((r) => ({
      feedUrl: r.feed_url,
      op: r.op === 'remove' ? 'remove' : 'add',
      timestamp: r.timestamp,
    }));

    const logRows = await db.getAllAsync<{
      id: string;
      timestamp: number;
      level: string;
      category: string;
      message: string;
    }>('SELECT * FROM diagnostic_logs ORDER BY timestamp DESC LIMIT 200');

    const logs: DiagnosticLogEntry[] = logRows.map((r) => ({
      id: r.id,
      timestamp: r.timestamp,
      level: r.level as DiagnosticLogEntry['level'],
      category: r.category,
      message: r.message,
    }));

    return {
      podcasts: podcastRows.map(mapPodcastRow),
      episodes: episodeRows.map(mapEpisodeRow),
      playlists: playlistRows.map(mapPlaylistRow),
      settings,
      smartSpeedSavedSeconds,
      v4vCheckCache,
      deferredSubscriptions: safeJsonParse(kvByKey.get('deferred_subscriptions'), []),
      stats,
      syncActions,
      subscriptionDeltas,
      tombstones,
      logs,
      lastEpisodeId: playbackSession.lastEpisodeId ?? null,
      lastQueueIds: playbackSession.lastQueueIds ?? [],
      lastPlaylistId: playbackSession.lastPlaylistId ?? null,
      lastQueueEdits: playbackSession.queueEdits ?? null,
      lastPassedIds: playbackSession.passedIds ?? null,
      lastFallbackIds: playbackSession.fallbackIds ?? null,
      lastQueueWrapped: playbackSession.wrapped ?? false,
    };
  },

  /**
   * CRITICAL FIX: Uses `ON CONFLICT(id) DO UPDATE SET ...` instead of `INSERT OR REPLACE`
   * so updating podcast settings, priorities, or refresh timestamps NEVER triggers
   * `ON DELETE CASCADE` on child `episodes`!
   * `not_subscribed`, `subscribed_at`, `peer_subscribed_at` and `awaiting_first_episodes` are written only with
   * a new row: a stale record can never move them. A peer raise goes through
   * `patchPodcastPeerSubscribedAt`; the episode write that first stores episodes clears the mark.
   */
  async upsertPodcast(podcast: Podcast): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await upsertPodcastIn(db, podcast);
    });
  },

  async deletePodcast(podcastId: string): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync('DELETE FROM podcasts WHERE id = ?', [podcastId]);
    });
  },

  async deleteEpisode(episodeId: string): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync('DELETE FROM episodes WHERE id = ?', [episodeId]);
    });
  },

  async upsertEpisode(ep: Episode): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync(
        `INSERT INTO episodes (
          id, podcast_id, guid, title, description, description_html, pub_date,
          duration_ms, position_ms, media_url, media_type, mime_type, file_size_bytes,
          alternate_media_url, alternate_media_type, alternate_mime_type, content_links_json,
          artwork_url, link, season, episode_number, episode_type, explicit,
          is_played, played_at, is_starred, download_status, download_progress,
          downloaded_automatically, local_file_uri, downloaded_at, download_error,
          chapters_url, chapters_json, transcript_url, transcript_type, value_json,
          bookmarks_json, is_archived, updated_at, added_at, chapters_source_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          description = excluded.description,
          description_html = excluded.description_html,
          pub_date = excluded.pub_date,
          duration_ms = excluded.duration_ms,
          position_ms = excluded.position_ms,
          media_url = excluded.media_url,
          media_type = excluded.media_type,
          mime_type = excluded.mime_type,
          file_size_bytes = excluded.file_size_bytes,
          alternate_media_url = excluded.alternate_media_url,
          alternate_media_type = excluded.alternate_media_type,
          alternate_mime_type = excluded.alternate_mime_type,
          content_links_json = excluded.content_links_json,
          artwork_url = excluded.artwork_url,
          link = excluded.link,
          season = excluded.season,
          episode_number = excluded.episode_number,
          episode_type = excluded.episode_type,
          explicit = excluded.explicit,
          is_played = excluded.is_played,
          played_at = excluded.played_at,
          is_starred = excluded.is_starred,
          download_status = excluded.download_status,
          download_progress = excluded.download_progress,
          downloaded_automatically = excluded.downloaded_automatically,
          local_file_uri = excluded.local_file_uri,
          downloaded_at = excluded.downloaded_at,
          download_error = excluded.download_error,
          chapters_url = excluded.chapters_url,
          ${KEEP_CHAPTERS}
          transcript_url = excluded.transcript_url,
          transcript_type = excluded.transcript_type,
          value_json = excluded.value_json,
          bookmarks_json = excluded.bookmarks_json,
          is_archived = excluded.is_archived,
          updated_at = excluded.updated_at`,
        [
          ep.id,
          ep.podcastId,
          ep.guid,
          ep.title,
          ep.description,
          ep.descriptionHtml ?? null,
          ep.pubDate,
          ep.durationMs,
          ep.positionMs,
          ep.mediaUrl,
          ep.mediaType,
          ep.mimeType,
          ep.fileSizeBytes,
          ep.alternateMediaUrl ?? null,
          ep.alternateMediaType ?? null,
          ep.alternateMimeType ?? null,
          ep.contentLinks && ep.contentLinks.length > 0 ? JSON.stringify(ep.contentLinks) : null,
          ep.artworkUrl ?? null,
          ep.link ?? null,
          ep.season ?? null,
          ep.episodeNumber ?? null,
          ep.episodeType ?? null,
          ep.explicit ? 1 : 0,
          ep.isPlayed ? 1 : 0,
          ep.playedAt ?? null,
          ep.isStarred ? 1 : 0,
          ep.downloadStatus,
          ep.downloadProgress,
          ep.downloadedAutomatically ? 1 : 0,
          ep.localFileUri ?? null,
          ep.downloadedAt ?? null,
          ep.downloadError ?? null,
          ep.chaptersUrl ?? null,
          JSON.stringify(ep.chapters),
          ep.transcriptUrl ?? null,
          ep.transcriptType ?? null,
          ep.valueBlock ? JSON.stringify(ep.valueBlock) : null,
          JSON.stringify(ep.bookmarks),
          ep.isArchived ? 1 : 0,
          ep.updatedAt ?? 0,
          ep.addedAt,
          ep.chaptersSource ? JSON.stringify(ep.chaptersSource) : null,
        ]
      );
    });
  },

  /**
   * Serialized exclusive transaction for feed refresh batches — strictly updates ONLY
   * feed-owned metadata columns on conflict, preserving user-owned playback position,
   * played/starred/archived flags, bookmarks, and intact local downloads inside SQLite!
   *
   * A changed enclosure URL resets the download columns, except for `keepDownloadStateIds`
   * (a rotated token, or a protected file): their stored download state is restored in the
   * same transaction, so a crash can never orphan the file.
   */
  async upsertRefreshedEpisodesBatch(
    episodes: Episode[],
    options: { keepDownloadStateIds?: ReadonlySet<string>; firstStoreOf?: string; playingEpisodeId?: string } = {}
  ): Promise<void> {
    const keepIds = options.keepDownloadStateIds;
    const firstStoreOf = options.firstStoreOf;
    // A successful fetch ends the wait for first episodes, also when the feed lists none.
    if (episodes.length === 0 && !firstStoreOf) return;
    await runSerialized(async () => {
      const db = await getDb();

      await writeRefreshedEpisodes(db, episodes, keepIds, firstStoreOf, false, options.playingEpisodeId);
    });
  },

  /**
   * Serialized exclusive transaction for full episode upserts (initial subscribe / restore / sync).
   */
  async upsertEpisodesBatch(
    episodes: Episode[],
    options: { firstStoreOf?: string } = {}
  ): Promise<void> {
    const { firstStoreOf } = options;
    if (episodes.length === 0 && !firstStoreOf) return;
    await runSerialized(async () => {
      const db = await getDb();
      await db.withExclusiveTransactionAsync(async (txn) => {
        // The same transaction ends the show's wait for its first episodes.
        if (firstStoreOf) await txn.runAsync(CLEAR_AWAITING_FIRST_EPISODES, [firstStoreOf]);
        for (const ep of episodes) {
          await txn.runAsync(
            `INSERT INTO episodes (
              id, podcast_id, guid, title, description, description_html, pub_date,
              duration_ms, position_ms, media_url, media_type, mime_type, file_size_bytes,
              alternate_media_url, alternate_media_type, alternate_mime_type, content_links_json,
              artwork_url, link, season, episode_number, episode_type, explicit,
              is_played, played_at, is_starred, download_status, download_progress,
              downloaded_automatically, local_file_uri, downloaded_at, download_error,
              chapters_url, chapters_json, transcript_url, transcript_type, value_json,
              bookmarks_json, is_archived, updated_at, added_at, chapters_source_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              title = excluded.title,
              description = excluded.description,
              description_html = excluded.description_html,
              pub_date = excluded.pub_date,
              duration_ms = excluded.duration_ms,
              position_ms = excluded.position_ms,
              media_url = excluded.media_url,
              media_type = excluded.media_type,
              mime_type = excluded.mime_type,
              file_size_bytes = excluded.file_size_bytes,
              alternate_media_url = excluded.alternate_media_url,
              alternate_media_type = excluded.alternate_media_type,
              alternate_mime_type = excluded.alternate_mime_type,
              content_links_json = excluded.content_links_json,
              artwork_url = excluded.artwork_url,
              link = excluded.link,
              season = excluded.season,
              episode_number = excluded.episode_number,
              episode_type = excluded.episode_type,
              explicit = excluded.explicit,
              is_played = excluded.is_played,
              played_at = excluded.played_at,
              is_starred = excluded.is_starred,
              download_status = excluded.download_status,
              download_progress = excluded.download_progress,
              downloaded_automatically = excluded.downloaded_automatically,
              local_file_uri = excluded.local_file_uri,
              downloaded_at = excluded.downloaded_at,
              download_error = excluded.download_error,
              chapters_url = excluded.chapters_url,
              ${KEEP_CHAPTERS}
              transcript_url = excluded.transcript_url,
              transcript_type = excluded.transcript_type,
              value_json = excluded.value_json,
              bookmarks_json = excluded.bookmarks_json,
              is_archived = excluded.is_archived,
              updated_at = excluded.updated_at`,
            [
              ep.id,
              ep.podcastId,
              ep.guid,
              ep.title,
              ep.description,
              ep.descriptionHtml ?? null,
              ep.pubDate,
              ep.durationMs,
              ep.positionMs,
              ep.mediaUrl,
              ep.mediaType,
              ep.mimeType,
              ep.fileSizeBytes,
              ep.alternateMediaUrl ?? null,
              ep.alternateMediaType ?? null,
              ep.alternateMimeType ?? null,
              ep.contentLinks && ep.contentLinks.length > 0
                ? JSON.stringify(ep.contentLinks)
                : null,
              ep.artworkUrl ?? null,
              ep.link ?? null,
              ep.season ?? null,
              ep.episodeNumber ?? null,
              ep.episodeType ?? null,
              ep.explicit ? 1 : 0,
              ep.isPlayed ? 1 : 0,
              ep.playedAt ?? null,
              ep.isStarred ? 1 : 0,
              ep.downloadStatus,
              ep.downloadProgress,
              ep.downloadedAutomatically ? 1 : 0,
              ep.localFileUri ?? null,
              ep.downloadedAt ?? null,
              ep.downloadError ?? null,
              ep.chaptersUrl ?? null,
              JSON.stringify(ep.chapters),
              ep.transcriptUrl ?? null,
              ep.transcriptType ?? null,
              ep.valueBlock ? JSON.stringify(ep.valueBlock) : null,
              JSON.stringify(ep.bookmarks),
              ep.isArchived ? 1 : 0,
              ep.updatedAt ?? 0,
              ep.addedAt,
              ep.chaptersSource ? JSON.stringify(ep.chaptersSource) : null,
            ]
          );
        }
      });
    });
  },

  /**
   * Narrow, fast playback position persistence (avoids rewriting HTML/chapters/bookmarks).
   */
  async updateEpisodePlaybackPosition(
    episodeId: string,
    positionMs: number,
    durationMs: number,
    isPlayed: boolean,
    playedAt: number | undefined
  ): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync(
        `UPDATE episodes
         SET position_ms = ?, duration_ms = ?, is_played = ?, played_at = ?, updated_at = ?
         WHERE id = ?`,
        [
          Math.max(0, Math.round(positionMs)),
          Math.max(0, Math.round(durationMs)),
          isPlayed ? 1 : 0,
          playedAt ?? null,
          Date.now(),
          episodeId,
        ]
      );
    });
  },

  async updateEpisodeStarred(episodeId: string, isStarred: boolean): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync(
        'UPDATE episodes SET is_starred = ?, updated_at = ? WHERE id = ?',
        [isStarred ? 1 : 0, Date.now(), episodeId]
      );
    });
  },

  /**
   * Local-only touch (queuing or starting playback). Leaves `updated_at` alone: it is the
   * sync revision, and a stamped one would beat a peer's played state. No upsert writes this
   * column, so a refresh or a user-state write keeps it.
   */
  async markEpisodeListenerTouched(episodeId: string, touchedAt: number): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync('UPDATE episodes SET listener_touched_at = ? WHERE id = ?', [
        Math.round(touchedAt),
        episodeId,
      ]);
    });
  },

  async updateEpisodeBookmarks(
    episodeId: string,
    bookmarks: EpisodeBookmark[]
  ): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync(
        'UPDATE episodes SET bookmarks_json = ?, updated_at = ? WHERE id = ?',
        [JSON.stringify(bookmarks), Date.now(), episodeId]
      );
    });
  },

  async updateEpisodeChapters(
    episodeId: string,
    chapters: Chapter[],
    source: ChapterSource | undefined,
    previous: Chapter[],
    requestedUrl?: string
  ): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync(
        // A refresh can commit publisher chapters before its in-memory merge.
        // A URL change alone leaves the old list in place. Keep that answer available
        // offline but never let it mark the new URL as already fetched.
        `UPDATE episodes SET chapters_json = ?, chapters_source_json =
           CASE WHEN chapters_url <> ? THEN ? ELSE ? END
         WHERE id = ? AND chapters_json = ?`,
        [JSON.stringify(chapters), requestedUrl ?? null, JSON.stringify({ kind: 'json', needsRefresh: true }),
          source ? JSON.stringify(source) : null, episodeId, JSON.stringify(previous)]
      );
    });
  },

  async updateEpisodeDownloadState(params: {
    episodeId: string;
    downloadStatus: DownloadStatus;
    downloadProgress: number;
    localFileUri?: string;
    fileSizeBytes?: number;
    downloadedAt?: number;
    downloadError?: string;
    downloadedAutomatically?: boolean;
  }): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync(
        `UPDATE episodes
         SET download_status = ?, download_progress = ?, local_file_uri = ?,
             file_size_bytes = COALESCE(?, file_size_bytes), downloaded_at = ?,
             download_error = ?, downloaded_automatically = COALESCE(?, downloaded_automatically)
         WHERE id = ?`,
        [
          params.downloadStatus,
          params.downloadProgress,
          params.localFileUri ?? null,
          params.fileSizeBytes ?? null,
          params.downloadedAt ?? null,
          params.downloadError ?? null,
          params.downloadedAutomatically === undefined
            ? null
            : params.downloadedAutomatically
              ? 1
              : 0,
          params.episodeId,
        ]
      );
    });
  },

  async clearDownloadsBatch(episodeIds: string[]): Promise<void> {
    if (episodeIds.length === 0) return;
    await runSerialized(async () => {
      const db = await getDb();
      await db.withExclusiveTransactionAsync(async (txn) => {
        for (const id of episodeIds) {
          await txn.runAsync(
            `UPDATE episodes
             SET download_status = 'not_downloaded', download_progress = 0,
                 local_file_uri = NULL, downloaded_at = NULL, download_error = NULL,
                 downloaded_automatically = 0
             WHERE id = ?`,
            [id]
          );
        }
      });
    });
  },

  async upsertPlaylist(playlist: Playlist): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync(
        `INSERT INTO playlists (
          id, name, icon, is_smart, is_built_in, sort_order, continuous_play,
          rules_json, manual_episode_ids_json, display_order, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          icon = excluded.icon,
          is_smart = excluded.is_smart,
          is_built_in = excluded.is_built_in,
          sort_order = excluded.sort_order,
          continuous_play = excluded.continuous_play,
          rules_json = excluded.rules_json,
          manual_episode_ids_json = excluded.manual_episode_ids_json,
          display_order = excluded.display_order,
          updated_at = excluded.updated_at`,
        [
          playlist.id,
          playlist.name,
          playlist.icon,
          playlist.isSmart ? 1 : 0,
          playlist.isBuiltIn ? 1 : 0,
          playlist.sortOrder,
          playlist.continuousPlay ? 1 : 0,
          playlist.rules ? JSON.stringify(playlist.rules) : null,
          JSON.stringify(playlist.manualEpisodeIds),
          playlist.displayOrder,
          playlist.createdAt,
          playlist.updatedAt,
        ]
      );
    });
  },

  async deletePlaylist(playlistId: string): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync('DELETE FROM playlists WHERE id = ?', [playlistId]);
    });
  },

  async saveSettings(settings: GlobalSettings): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync(
        'INSERT OR REPLACE INTO kv_store (key, value) VALUES (?, ?)',
        ['global_settings', JSON.stringify(settings)]
      );
    });
  },

  async saveSmartSpeedSavedSeconds(seconds: number): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync(
        'INSERT OR REPLACE INTO kv_store (key, value) VALUES (?, ?)',
        [SMART_SPEED_SAVED_KEY, String(Math.max(0, Math.round(seconds)))]
      );
    });
  },

  async saveCloudBackupMeta(meta: CloudBackupMeta): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync(
        'INSERT OR REPLACE INTO kv_store (key, value) VALUES (?, ?)',
        [CLOUD_BACKUP_META_KEY, JSON.stringify(meta)]
      );
    });
  },

  async saveV4vCheckCache(cache: V4vCheckCache): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync(
        'INSERT OR REPLACE INTO kv_store (key, value) VALUES (?, ?)',
        [V4V_CHECK_CACHE_KEY, JSON.stringify(cache)]
      );
    });
  },

  async savePlaybackSession(session: {
    lastEpisodeId: string | null;
    lastQueueIds: string[];
    lastPlaylistId: string | null;
    queueEdits?: { pinnedIds: string[]; appendedIds: string[]; removedIds: string[] };
    passedIds?: string[];
    fallbackIds?: string[];
    wrapped?: boolean;
  }): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync(
        'INSERT OR REPLACE INTO kv_store (key, value) VALUES (?, ?)',
        ['playback_session', JSON.stringify(session)]
      );
    });
  },

  async saveDeferredSubscriptions(shows: Podcast[]): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync('INSERT OR REPLACE INTO kv_store (key, value) VALUES (?, ?)',
        ['deferred_subscriptions', JSON.stringify(shows)]);
    });
  },

  async saveSyncTombstones(tombstones: SubscriptionTombstones): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await saveSyncTombstonesIn(db, tombstones);
    });
  },

  async upsertStat(stat: ListeningStatEntry): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync(
        `INSERT INTO listening_stats (
          podcast_id, total_listened_seconds, episodes_completed, last_listened_at
        ) VALUES (?, ?, ?, ?)
        ON CONFLICT(podcast_id) DO UPDATE SET
          total_listened_seconds = excluded.total_listened_seconds,
          episodes_completed = excluded.episodes_completed,
          last_listened_at = excluded.last_listened_at`,
        [
          stat.podcastId,
          stat.totalListenedSeconds,
          stat.episodesCompleted,
          stat.lastListenedAt,
        ]
      );
    });
  },

  async recordSubscriptionDelta(delta: PendingSubscriptionDelta): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await recordSubscriptionDeltaIn(db, delta);
    });
  },

  async clearSubscriptionDeltas(deltas: PendingSubscriptionDelta[]): Promise<void> {
    if (deltas.length === 0) return;
    await runSerialized(async () => {
      const db = await getDb();
      await db.withExclusiveTransactionAsync(async (txn) => {
        for (const d of deltas) {
          await txn.runAsync(
            'DELETE FROM subscription_deltas WHERE feed_url = ? AND op = ? AND timestamp <= ?',
            [d.feedUrl, d.op, d.timestamp]
          );
        }
      });
    });
  },

  async enqueueSyncAction(action: SyncEpisodeAction): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync(
        `INSERT OR REPLACE INTO sync_actions (
          id, podcast_url, episode_url, guid, action, timestamp, started, position, total, synced
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          action.id,
          action.podcastUrl,
          action.episodeUrl,
          action.guid ?? null,
          action.action,
          action.timestamp,
          action.started ?? null,
          action.position ?? null,
          action.total ?? null,
          action.synced ? 1 : 0,
        ]
      );
    });
  },

  /**
   * Deletes only the exact rows the server accepted. Play actions reuse one id per episode,
   * so a newer row queued during the upload must survive the acknowledgement.
   */
  async markSyncActionsSynced(actions: SyncEpisodeAction[]): Promise<void> {
    if (actions.length === 0) return;
    await runSerialized(async () => {
      const db = await getDb();
      await db.withExclusiveTransactionAsync(async (txn) => {
        for (const a of actions) {
          await txn.runAsync(
            `DELETE FROM sync_actions
             WHERE id = ? AND timestamp = ? AND action = ? AND position IS ?`,
            [a.id, a.timestamp, a.action, a.position ?? null]
          );
        }
      });
    });
  },

  /** Update-only artwork patch: never re-inserts a podcast that was just unsubscribed. */
  async patchPodcastArtwork(
    podcastId: string,
    artworkUrl: string,
    artworkUpdatedAt: number
  ): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync(
        'UPDATE podcasts SET artwork_url = ?, artwork_updated_at = ? WHERE id = ?',
        [artworkUrl, artworkUpdatedAt, podcastId]
      );
    });
  },

  /** Update-only Value-for-Value patch: never re-inserts an unsubscribed podcast. */
  async patchPodcastValueBlock(podcastId: string, valueBlock: Podcast['valueBlock']): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync('UPDATE podcasts SET value_json = ? WHERE id = ?', [
        valueBlock ? JSON.stringify(valueBlock) : null,
        podcastId,
      ]);
    });
  },

  /** The feed URL saved for a podcast id, or null when no row has that id. */
  async loadPodcastFeedUrl(podcastId: string): Promise<string | null> {
    const db = await getDb();
    const row = await db.getFirstAsync<{ feed_url: string }>(
      'SELECT feed_url FROM podcasts WHERE id = ?',
      [podcastId]
    );
    return row?.feed_url ?? null;
  },

  /** Update-only: the publisher moved the feed; the old address's HTTP cache no longer applies. */
  async patchPodcastFeedUrl(podcastId: string, feedUrl: string): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync(
        'UPDATE podcasts SET feed_url = ?, etag = NULL, last_modified = NULL WHERE id = ?',
        [feedUrl, podcastId]
      );
    });
  },

  /** A settings edit can land just after Add. Read the login and other settings
   * from the serialized row, and never write the old feed metadata back. */
  async patchPodcastSettings(id: string, patch: Partial<Podcast['settings']>, revision: number) {
    await runSerialized(async () => {
      const db = await getDb();
      const row = await db.getFirstAsync<{ settings_json: string }>(
        'SELECT settings_json FROM podcasts WHERE id = ?', [id]
      );
      if (!row) return;
      const settings = { ...JSON.parse(row.settings_json), ...patch };
      await db.runAsync('UPDATE podcasts SET settings_json = ?, updated_at = ? WHERE id = ?',
        [JSON.stringify(settings), revision, id]);
    });
  },

  /** First Add and promotion publish the same all-or-nothing subscription. */
  async commitSubscription(params: {
    promoting: boolean;
    previousFeedUrl?: string;
    podcast: Podcast;
    episodes: Episode[];
    delta: PendingSubscriptionDelta | null;
    tombstones: SubscriptionTombstones;
    playlistRevisions: ReadonlyMap<string, number>;
  }): Promise<void> {
    const { podcast, episodes, delta, tombstones, playlistRevisions } = params;
    await runSerialized(async () => {
      const db = await getDb();
      await db.withExclusiveTransactionAsync(async txn => {
        const changed = await txn.runAsync(
          'UPDATE podcasts SET not_subscribed = 0, subscribed_at = ?, peer_subscribed_at = ?, awaiting_first_episodes = 0 WHERE id = ? AND feed_url = ? AND not_subscribed = 1',
          [Math.round(podcast.subscribedAt), podcast.peerSubscribedAt ?? 0, podcast.id, params.previousFeedUrl ?? podcast.feedUrl]
        );
        // A failed cleanup may have left a matching hidden row on disk only.
        // A real promotion must still find precisely the row it started with.
        if (!changed.changes && (params.promoting ||
            await txn.getFirstAsync('SELECT id FROM podcasts WHERE id = ?', [podcast.id]))) {
          throw new Error('The saved show changed. Please try again.');
        }
        await upsertPodcastIn(txn, podcast);
        await writeRefreshedEpisodes(txn, episodes, new Set(episodes.map(e => e.id)), undefined, true);
        if (delta) await recordSubscriptionDeltaIn(txn, delta);
        await saveSyncTombstonesIn(txn, tombstones);
        for (const [id, revision] of playlistRevisions) {
          await txn.runAsync('UPDATE playlists SET updated_at = MAX(updated_at, ?) WHERE id = ?', [revision, id]);
        }
      });
    });
  },

  /**
   * Update-only: a peer re-subscribed later, so the membership revision moves forward.
   * `subscribed_at` (the backlog line) stays. `upsertPodcast` sets this column only on a new
   * row, so a raise survives every refresh.
   */
  async patchPodcastPeerSubscribedAt(podcastId: string, peerSubscribedAt: number): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync(
        'UPDATE podcasts SET peer_subscribed_at = MAX(peer_subscribed_at, ?) WHERE id = ?',
        [Math.round(peerSubscribedAt), podcastId]
      );
    });
  },

  /**
   * Narrow write of the user-owned episode fields that sync and restore change, so a
   * concurrent download or refresh write to the same row is never overwritten.
   */
  async updateEpisodeUserStatesBatch(episodes: Episode[], measuredId?: string): Promise<void> {
    if (episodes.length === 0) return;
    await runSerialized(async () => {
      const db = await getDb();
      await db.withExclusiveTransactionAsync(async (txn) => {
        for (const ep of episodes) {
          await txn.runAsync(
            `UPDATE episodes
             SET position_ms = ?, is_played = ?, played_at = ?, is_starred = ?,
                 bookmarks_json = ?, updated_at = ?, duration_ms = COALESCE(?, duration_ms)
             WHERE id = ?`,
            [
              Math.max(0, Math.round(ep.positionMs)),
              ep.isPlayed ? 1 : 0,
              ep.playedAt ?? null,
              ep.isStarred ? 1 : 0,
              JSON.stringify(ep.bookmarks),
              ep.updatedAt ?? 0,
              ep.id === measuredId && ep.durationMs > 0 ? Math.round(ep.durationMs) : null,
              ep.id,
            ]
          );
        }
      });
    });
  },

  async loadPendingEpisodeStates(): Promise<PendingEpisodeState[]> {
    const db = await getDb();
    return readPendingEpisodeStates(db);
  },

  async upsertPendingEpisodeStates(states: PendingEpisodeState[]): Promise<void> {
    if (states.length === 0) return;
    await runSerialized(async () => {
      const db = await getDb();
      await db.withExclusiveTransactionAsync(async (txn) => {
        for (const st of states) {
          await txn.runAsync(
            `INSERT OR REPLACE INTO pending_episode_states
               (key, source, feed_url, created_at, payload_json)
             VALUES (?, ?, ?, ?, ?)`,
            [st.key, st.source, st.podcastFeedUrl, st.createdAt, JSON.stringify(st)]
          );
        }
      });
    });
  },

  async deletePendingEpisodeStates(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    await runSerialized(async () => {
      const db = await getDb();
      await db.withExclusiveTransactionAsync(async (txn) => {
        for (const key of keys) {
          await txn.runAsync('DELETE FROM pending_episode_states WHERE key = ?', [key]);
        }
      });
    });
  },

  /** Failed remote gPodder subscription adds, bound to the account they came from. */
  async loadGPodderPendingAdds(identityKey: string): Promise<GPodderPendingAdd[]> {
    const db = await getDb();
    const row = await db.getFirstAsync<{ value: string }>(
      'SELECT value FROM kv_store WHERE key = ?',
      [GPODDER_PENDING_ADDS_KEY]
    );
    return parseGPodderPendingAdds(safeJsonParse<unknown>(row?.value, null), identityKey);
  },

  async saveGPodderPendingAdds(identityKey: string, adds: GPodderPendingAdd[]): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync('INSERT OR REPLACE INTO kv_store (key, value) VALUES (?, ?)', [
        GPODDER_PENDING_ADDS_KEY,
        serializeGPodderPendingAdds(identityKey, adds),
      ]);
    });
  },

  /** Resume points of archive streams, which have no episode row, with their wallet's tag. On this device only. */
  async loadArchivePlaybackProgress(): Promise<StoredArchiveProgress> {
    const db = await getDb();
    const row = await db.getFirstAsync<{ value: string }>(
      'SELECT value FROM kv_store WHERE key = ?',
      [ARCHIVE_PLAYBACK_PROGRESS_KEY]
    );
    return parseStoredArchiveProgress(safeJsonParse<unknown>(row?.value, {}), Date.now());
  },

  async saveArchivePlaybackProgress(progress: StoredArchiveProgress): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync('INSERT OR REPLACE INTO kv_store (key, value) VALUES (?, ?)', [
        ARCHIVE_PLAYBACK_PROGRESS_KEY,
        JSON.stringify(progress),
      ]);
    });
  },

  /**
   * The iTunes ids, GUIDs and feeds of shows added from the Add tab, by podcast id. Kept on
   * this device only (never synced or backed up); read raw, as the caller validates it
   * (`parseStoredDirectoryIdentities`). Damaged JSON throws, as a failed read.
   */
  async loadDirectoryIdentities(): Promise<unknown> {
    const db = await getDb();
    const row = await db.getFirstAsync<{ value: string }>(
      'SELECT value FROM kv_store WHERE key = ?',
      [DIRECTORY_IDENTITIES_KEY]
    );
    return readSavedIdentitiesJson(row?.value);
  },

  async saveDirectoryIdentities(
    identities: Readonly<Record<string, DirectoryShowIdentity>>
  ): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync('INSERT OR REPLACE INTO kv_store (key, value) VALUES (?, ?)', [
        DIRECTORY_IDENTITIES_KEY,
        JSON.stringify(identities),
      ]);
    });
  },

  /** The version of the YouTube terms the listener agreed to, or null. */
  async loadYoutubeAgreement(): Promise<string | null> {
    const db = await getDb();
    const row = await db.getFirstAsync<{ value: string }>('SELECT value FROM kv_store WHERE key = ?', [
      YOUTUBE_NOTICE_KEY,
    ]);
    return row?.value ?? null;
  },

  async saveYoutubeAgreement(version: string): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync('INSERT OR REPLACE INTO kv_store (key, value) VALUES (?, ?)', [YOUTUBE_NOTICE_KEY, version]);
    });
  },

  /**
   * What Podcast Index answered about the feed addresses of shows added from a directory
   * (ADR-047), by listing address. Kept on this device only; read raw, as the caller validates
   * it (`parseStoredFeedListings`). Damaged JSON reads as none, so it is replaced.
   */
  async loadFeedListings(): Promise<unknown> {
    const db = await getDb();
    const row = await db.getFirstAsync<{ value: string }>('SELECT value FROM kv_store WHERE key = ?', [
      FEED_LISTINGS_KEY,
    ]);
    if (row?.value == null) return undefined;
    try {
      return JSON.parse(row.value);
    } catch {
      // Damaged text is no answer: the next save replaces it (review: Neon F7). A failed read still throws.
      return undefined;
    }
  },

  async saveFeedListings(listings: FeedListings): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync('INSERT OR REPLACE INTO kv_store (key, value) VALUES (?, ?)', [
        FEED_LISTINGS_KEY,
        JSON.stringify(listings),
      ]);
    });
  },

  /** Per-show Watch Video manual sync offsets (seconds), stored on device only. */
  async loadShowVideoOffsets(): Promise<ShowVideoOffsetsMap> {
    const db = await getDb();
    const row = await db.getFirstAsync<{ value: string }>(
      'SELECT value FROM kv_store WHERE key = ?',
      [SHOW_VIDEO_OFFSETS_KEY]
    );
    return parseStoredShowVideoOffsets(safeJsonParse<unknown>(row?.value, {}));
  },

  async saveShowVideoOffsets(offsets: ShowVideoOffsetsMap): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync('INSERT OR REPLACE INTO kv_store (key, value) VALUES (?, ?)', [
        SHOW_VIDEO_OFFSETS_KEY,
        JSON.stringify(parseStoredShowVideoOffsets(offsets)),
      ]);
    });
  },

  /** On-device cache of public video chapter alignments per (episodeKey, videoId). */
  async loadVideoAlignCache(): Promise<VideoAlignCacheMap> {
    const db = await getDb();
    const row = await db.getFirstAsync<{ value: string }>(
      'SELECT value FROM kv_store WHERE key = ?',
      [VIDEO_ALIGN_CACHE_KEY]
    );
    return parseStoredVideoAlignCache(safeJsonParse<unknown>(row?.value, {}));
  },

  async saveVideoAlignCache(cache: VideoAlignCacheMap): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync('INSERT OR REPLACE INTO kv_store (key, value) VALUES (?, ?)', [
        VIDEO_ALIGN_CACHE_KEY,
        JSON.stringify(pruneVideoAlignCache(cache)),
      ]);
      await db.runAsync('DELETE FROM kv_store WHERE key = ?', [LEGACY_VIDEO_ALIGN_CACHE_KEY]);
    });
  },

  /** Per-show Watch Video consecutive background miss cooldowns (14-day cap, bounded to 500 shows). */
  async loadVideoShowMisses(): Promise<VideoShowMissMap> {
    const db = await getDb();
    const row = await db.getFirstAsync<{ value: string }>(
      'SELECT value FROM kv_store WHERE key = ?',
      [VIDEO_SHOW_MISSES_KEY]
    );
    return parseStoredVideoShowMisses(safeJsonParse<unknown>(row?.value, {}));
  },

  async saveVideoShowMisses(misses: VideoShowMissMap): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync('INSERT OR REPLACE INTO kv_store (key, value) VALUES (?, ?)', [
        VIDEO_SHOW_MISSES_KEY,
        JSON.stringify(pruneVideoShowMisses(misses, Date.now())),
      ]);
    });
  },

  async addLog(entry: DiagnosticLogEntry): Promise<void> {
    await runSerialized(async () => {
      const db = await getDb();
      await db.runAsync(
        'INSERT OR REPLACE INTO diagnostic_logs (id, timestamp, level, category, message) VALUES (?, ?, ?, ?, ?)',
        [entry.id, entry.timestamp, entry.level, entry.category, entry.message]
      );
      logInsertsSincePrune += 1;
      if (logInsertsSincePrune >= LOG_PRUNE_BATCH_SIZE) {
        logInsertsSincePrune = 0;
        await db.runAsync(
          'DELETE FROM diagnostic_logs WHERE id NOT IN (SELECT id FROM diagnostic_logs ORDER BY timestamp DESC LIMIT 200)'
        );
      }
    });
  },

  async clearLogs(): Promise<void> {
    await runSerialized(async () => {
      logInsertsSincePrune = 0;
      const db = await getDb();
      await db.runAsync('DELETE FROM diagnostic_logs');
    });
  },
};

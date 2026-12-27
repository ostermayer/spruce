/**
 * The notes database's schema (`pine_notes.db`) and its migrations, step by step. It takes the
 * subset of the expo-sqlite async API it uses (`NotesDatabase`), so it runs in Node tests on
 * `node:sqlite`; `notesStorage.ts` opens the real database and calls `migrateNotesDatabase`.
 */

export const NOTES_SCHEMA_VERSION = 14;

/** What the notes queries bind: no blobs or booleans. */
export type NotesBindValue = string | number | null;

/** The subset of expo-sqlite's `SQLiteDatabase` the notes schema and row queries use. */
export interface NotesDatabase {
  execAsync(source: string): Promise<void>;
  runAsync(source: string, params: NotesBindValue[]): Promise<{ changes: number }>;
  getFirstAsync<T>(source: string, params: NotesBindValue[]): Promise<T | null>;
  getAllAsync<T>(source: string, params: NotesBindValue[]): Promise<T[]>;
}

const EPISODE_NOTES_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS episode_notes (
    id TEXT PRIMARY KEY NOT NULL,
    episode_key TEXT NOT NULL UNIQUE,
    episode_id TEXT,
    podcast_id TEXT,
    podcast_title TEXT NOT NULL,
    episode_title TEXT NOT NULL,
    artwork_url TEXT,
    feed_url TEXT NOT NULL,
    episode_guid TEXT NOT NULL,
    media_url TEXT NOT NULL,
    transcript_url TEXT,
    published_at INTEGER NOT NULL DEFAULT 0,
    listened_at INTEGER NOT NULL DEFAULT 0,
    duration_sec INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending_backfill',
    job_id TEXT,
    provider TEXT,
    eta_seconds INTEGER,
    error_message TEXT,
    summary TEXT NOT NULL DEFAULT '',
    highlights_json TEXT NOT NULL DEFAULT '[]',
    books_and_tools_json TEXT NOT NULL DEFAULT '[]',
    people_and_orgs_json TEXT NOT NULL DEFAULT '[]',
    links_json TEXT NOT NULL DEFAULT '[]',
    figures_and_quotes_json TEXT NOT NULL DEFAULT '[]',
    tags_json TEXT NOT NULL DEFAULT '[]',
    transcript_json TEXT NOT NULL DEFAULT '[]',
    ad_segments_json TEXT NOT NULL DEFAULT '[]',
    notes_markdown TEXT NOT NULL DEFAULT '',
    local_md_filename TEXT,
    cost_micros INTEGER,
    cached_hit INTEGER NOT NULL DEFAULT 0,
    is_private_feed INTEGER,
    private_source_hash TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    measured_duration_sec REAL,
    ad_timeline_updated_at INTEGER,
    possible_ad_segments_json TEXT NOT NULL DEFAULT '[]'
  );

  CREATE INDEX IF NOT EXISTS idx_episode_notes_status
    ON episode_notes(status, listened_at DESC);

  CREATE INDEX IF NOT EXISTS idx_episode_notes_listened
    ON episode_notes(listened_at DESC, published_at DESC, created_at DESC);

  CREATE INDEX IF NOT EXISTS idx_episode_notes_episode_id
    ON episode_notes(episode_id);
`;

const NOTES_KV_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS notes_kv (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL
  );
`;

const AD_TIMESTAMPS_CACHE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS ad_timestamps_cache (
    cache_key TEXT PRIMARY KEY NOT NULL,
    key_type TEXT NOT NULL,
    ad_segments_json TEXT NOT NULL DEFAULT '[]',
    possible_ad_segments_json TEXT NOT NULL DEFAULT '[]',
    duration_sec REAL,
    updated_at INTEGER NOT NULL,
    duration_updated_at INTEGER,
    checked_updated_at INTEGER
  );
`;

const PERSONAL_NOTES_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS personal_notes (
    episode_key TEXT PRIMARY KEY NOT NULL,
    markdown TEXT NOT NULL,
    podcast_title TEXT NOT NULL,
    episode_title TEXT NOT NULL,
    feed_url TEXT,
    artwork_url TEXT,
    published_at INTEGER NOT NULL DEFAULT 0,
    episode_id TEXT,
    podcast_id TEXT,
    is_private_feed INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
`;

const CREDIT_TOPUPS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS credit_topups (
    id TEXT PRIMARY KEY NOT NULL,
    amount_micros INTEGER NOT NULL,
    method TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
`;

/**
 * One DAI alignment per downloaded file of an episode (`daiAlignmentRows.ts`, ADR-049): run once
 * per episode key and file content hash (SHA-256 of every byte), against the anchors named by
 * `anchors_id`.
 */
const DAI_ALIGNMENTS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS dai_alignments (
    episode_key TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    anchors_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    status TEXT NOT NULL,
    reason TEXT,
    coverage REAL NOT NULL DEFAULT 0,
    ad_segments_json TEXT NOT NULL DEFAULT '[]',
    possible_ad_segments_json TEXT NOT NULL DEFAULT '[]',
    attempts INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (episode_key, content_hash)
  );
`;

/**
 * Full-track DAI alignment verdicts (Revision 2 / ADR-051), kept apart from ADR-049 v1 rows so
 * existing v1 results reload intact and a failed v2 attempt can never overwrite a working v1 row.
 */
const DAI_TRACK_ALIGNMENTS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS dai_track_alignments (
    episode_key TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    track_sha256 TEXT NOT NULL,
    timeline_digest TEXT NOT NULL,
    ad_library_sha256 TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL,
    tier TEXT NOT NULL DEFAULT 'A',
    status TEXT NOT NULL,
    reason TEXT,
    coverage REAL NOT NULL DEFAULT 0,
    ad_segments_json TEXT NOT NULL DEFAULT '[]',
    possible_ad_segments_json TEXT NOT NULL DEFAULT '[]',
    show_runs_json TEXT NOT NULL DEFAULT '[]',
    attempts INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (episode_key, content_hash)
  );
`;

const setVersionSql = (version: number) => `PRAGMA user_version = ${version};`;

/** Every table at the current schema; a table already there keeps its shape. */
async function createNotesTables(db: NotesDatabase): Promise<void> {
  await db.execAsync(
    EPISODE_NOTES_TABLE_SQL +
      NOTES_KV_TABLE_SQL +
      AD_TIMESTAMPS_CACHE_TABLE_SQL +
      PERSONAL_NOTES_TABLE_SQL +
      CREDIT_TOPUPS_TABLE_SQL +
      DAI_ALIGNMENTS_TABLE_SQL +
      DAI_TRACK_ALIGNMENTS_TABLE_SQL
  );
}

/**
 * Adds a column to `episode_notes` unless it is there: a migration that ran before its
 * `user_version` was written runs again on the next launch.
 */
async function addColumnIfMissing(
  db: NotesDatabase,
  table: 'episode_notes' | 'personal_notes' | 'ad_timestamps_cache',
  column: string,
  definition: string
): Promise<void> {
  const columns = await db.getAllAsync<{ name: string }>(`PRAGMA table_info(${table})`, []);
  if (columns.some((c) => c.name === column)) return;
  await db.execAsync(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
}

function addNoteColumnIfMissing(db: NotesDatabase, column: string, definition: string): Promise<void> {
  return addColumnIfMissing(db, 'episode_notes', column, definition);
}

interface MigrationStep {
  /** The schema version this step brings a database to. */
  version: number;
  migrate(db: NotesDatabase): Promise<void>;
}

/** Each step a database below its version runs, in order. */
const MIGRATION_STEPS: readonly MigrationStep[] = [
  { version: 2, migrate: (db) => addNoteColumnIfMissing(db, 'ad_segments_json', "TEXT NOT NULL DEFAULT '[]'") },
  { version: 3, migrate: (db) => db.execAsync(AD_TIMESTAMPS_CACHE_TABLE_SQL) },
  // NULL: a note made before its feed's privacy was recorded.
  { version: 4, migrate: (db) => addNoteColumnIfMissing(db, 'is_private_feed', 'INTEGER') },
  // NULL: a public note, or one made before its private source was recorded.
  { version: 5, migrate: (db) => addNoteColumnIfMissing(db, 'private_source_hash', 'TEXT') },
  {
    version: 6,
    migrate: async (db) => {
      await db.execAsync(PERSONAL_NOTES_TABLE_SQL);
      await addColumnIfMissing(db, 'personal_notes', 'is_private_feed', 'INTEGER NOT NULL DEFAULT 0');
    },
  },
  {
    version: 7,
    migrate: async (db) => {
      await db.execAsync(CREDIT_TOPUPS_TABLE_SQL);
      await addColumnIfMissing(db, 'personal_notes', 'is_private_feed', 'INTEGER NOT NULL DEFAULT 0');
      await addColumnIfMissing(db, 'ad_timestamps_cache', 'possible_ad_segments_json', "TEXT NOT NULL DEFAULT '[]'");
    },
  },
  // NULL: cached episode-level timestamps saved before server cut durationSec was recorded.
  // As the first 1.0.3 build shipped it: a database at 8 may have this column only.
  { version: 8, migrate: (db) => addColumnIfMissing(db, 'ad_timestamps_cache', 'duration_sec', 'REAL') },
  // The server-measured length of the cut ad times came from (NULL when unknown), and a note's
  // possible ads, in the note's own row so one write saves them with it. Each counts only while
  // its stamp equals the row's `updated_at`: an older app rewriting the row after a downgrade
  // moves `updated_at` but cannot see them, so they then no longer count.
  {
    version: 9,
    migrate: async (db) => {
      await addColumnIfMissing(db, 'ad_timestamps_cache', 'duration_sec', 'REAL');
      await addColumnIfMissing(db, 'ad_timestamps_cache', 'duration_updated_at', 'INTEGER');
      await addNoteColumnIfMissing(db, 'measured_duration_sec', 'REAL');
      await addNoteColumnIfMissing(db, 'ad_timeline_updated_at', 'INTEGER');
      await addNoteColumnIfMissing(db, 'possible_ad_segments_json', "TEXT NOT NULL DEFAULT '[]'");
    },
  },
  // DAI alignments of downloaded files. Older versions never read the table.
  { version: 10, migrate: (db) => db.execAsync(DAI_ALIGNMENTS_TABLE_SQL) },
  // A test build's schema 10 keyed alignments by the sampled audio hash: that table is dropped and
  // made anew (its rows are only a cache: each file aligns again; review round 2, Astra F15).
  { version: 11, migrate: rebuildSampledHashAlignments },
  // Full-track DAI alignments (v2) stored beside v1 so failed v2 runs never erase valid v1 rows.
  { version: 12, migrate: (db) => db.execAsync(DAI_TRACK_ALIGNMENTS_TABLE_SQL) },
  // Index episode_id so `selectNote`'s `OR episode_id = ?` uses multi-index lookup instead of a
  // full scan, and widen idx_episode_notes_listened to cover selectAllNotes's three-column ORDER BY.
  {
    version: 13,
    migrate: (db) =>
      db.execAsync(`
        DROP INDEX IF EXISTS idx_episode_notes_listened;
        CREATE INDEX IF NOT EXISTS idx_episode_notes_listened
          ON episode_notes(listened_at DESC, published_at DESC, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_episode_notes_episode_id
          ON episode_notes(episode_id);
      `),
  },
  // NULL, or not the row's `updated_at`: an older version saved these ad times, so they are asked
  // for once more (ADR-061). An older app after a downgrade writes rows without seeing the mark.
  { version: 14, migrate: (db) => addColumnIfMissing(db, 'ad_timestamps_cache', 'checked_updated_at', 'INTEGER') },
];

async function rebuildSampledHashAlignments(db: NotesDatabase): Promise<void> {
  const columns = await db.getAllAsync<{ name: string }>('PRAGMA table_info(dai_alignments)', []);
  if (columns.length > 0 && !columns.some((c) => c.name === 'content_hash')) {
    await db.execAsync('DROP TABLE dai_alignments;');
  }
  await db.execAsync(DAI_ALIGNMENTS_TABLE_SQL);
}

/** The database's schema version (`PRAGMA user_version`); 0 for a new database. */
export async function notesSchemaVersion(db: NotesDatabase): Promise<number> {
  const row = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version', []);
  return row?.user_version ?? 0;
}

/**
 * Brings the notes database to `NOTES_SCHEMA_VERSION`: a new one gets every table at once; an
 * older one runs each step above its version, keeping every row, then records the version.
 */
export async function migrateNotesDatabase(db: NotesDatabase): Promise<void> {
  const version = await notesSchemaVersion(db);
  // Version 0 is a new database, or a first launch that stopped before writing its version and
  // left tables of an older shape. Creating keeps those as they are, so every step runs too.
  if (version < 1) await createNotesTables(db);
  for (const step of MIGRATION_STEPS) {
    if (version < step.version) await step.migrate(db);
  }
  if (version < NOTES_SCHEMA_VERSION) await db.execAsync(setVersionSql(NOTES_SCHEMA_VERSION));
}

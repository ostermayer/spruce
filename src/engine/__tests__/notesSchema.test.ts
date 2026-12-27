import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { deleteEpisodeAdTimestampsRow, selectCachedAdTimestamps, upsertAdTimestampsRow } from '../notes/adTimestampRows';
import { EpisodeNote } from '../notes/notesModel';
import {
  deletePersonalNoteRow,
  selectAllNotes,
  selectAllPersonalNotes,
  selectNote,
  selectPersonalNote,
  upsertNoteRow,
  upsertPersonalNoteRow,
} from '../notes/noteRows';
import {
  migrateNotesDatabase,
  NOTES_SCHEMA_VERSION,
  NotesBindValue,
  NotesDatabase,
  notesSchemaVersion,
} from '../notes/notesSchema';

/** `node:sqlite` behind the expo-sqlite async calls the notes storage uses. */
function nodeNotesDatabase(db: DatabaseSync): NotesDatabase {
  return {
    execAsync: async (source) => {
      db.exec(source);
    },
    runAsync: async (source, params) => ({ changes: Number(db.prepare(source).run(...params).changes) }),
    getFirstAsync: async <T>(source: string, params: NotesBindValue[]) =>
      (db.prepare(source).get(...params) as T | undefined) ?? null,
    getAllAsync: async <T>(source: string, params: NotesBindValue[]) => db.prepare(source).all(...params) as T[],
  };
}

/** The columns `episode_notes` had at schema 1, in the order 1.0.0's first schema made them. */
const V1_COLUMNS = [
  'id TEXT PRIMARY KEY NOT NULL',
  'episode_key TEXT NOT NULL UNIQUE',
  'episode_id TEXT',
  'podcast_id TEXT',
  'podcast_title TEXT NOT NULL',
  'episode_title TEXT NOT NULL',
  'artwork_url TEXT',
  'feed_url TEXT NOT NULL',
  'episode_guid TEXT NOT NULL',
  'media_url TEXT NOT NULL',
  'transcript_url TEXT',
  'published_at INTEGER NOT NULL DEFAULT 0',
  'listened_at INTEGER NOT NULL DEFAULT 0',
  'duration_sec INTEGER NOT NULL DEFAULT 0',
  "status TEXT NOT NULL DEFAULT 'pending_backfill'",
  'job_id TEXT',
  'provider TEXT',
  'eta_seconds INTEGER',
  'error_message TEXT',
  "summary TEXT NOT NULL DEFAULT ''",
  "highlights_json TEXT NOT NULL DEFAULT '[]'",
  "books_and_tools_json TEXT NOT NULL DEFAULT '[]'",
  "people_and_orgs_json TEXT NOT NULL DEFAULT '[]'",
  "links_json TEXT NOT NULL DEFAULT '[]'",
  "figures_and_quotes_json TEXT NOT NULL DEFAULT '[]'",
  "tags_json TEXT NOT NULL DEFAULT '[]'",
  "transcript_json TEXT NOT NULL DEFAULT '[]'",
  "notes_markdown TEXT NOT NULL DEFAULT ''",
  'local_md_filename TEXT',
  'cost_micros INTEGER',
  'cached_hit INTEGER NOT NULL DEFAULT 0',
  'created_at INTEGER NOT NULL',
  'updated_at INTEGER NOT NULL',
];

/** What each later schema added, as its migration step adds it. */
const ADDED_COLUMNS: Record<number, string | undefined> = {
  2: "ad_segments_json TEXT NOT NULL DEFAULT '[]'",
  4: 'is_private_feed INTEGER',
  5: 'private_source_hash TEXT',
};

const AD_CACHE_TABLE = `CREATE TABLE ad_timestamps_cache (
  cache_key TEXT PRIMARY KEY NOT NULL, key_type TEXT NOT NULL,
  ad_segments_json TEXT NOT NULL DEFAULT '[]', updated_at INTEGER NOT NULL);`;

/** A notes database as an older app version left it, at `version`. */
function legacyDatabase(version: number): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  const columns = [...V1_COLUMNS];
  for (let v = 2; v <= version; v += 1) if (ADDED_COLUMNS[v]) columns.push(ADDED_COLUMNS[v]!);
  db.exec(`CREATE TABLE episode_notes (${columns.join(', ')});`);
  db.exec('CREATE TABLE notes_kv (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);');
  if (version >= 3) db.exec(AD_CACHE_TABLE);
  db.exec(`PRAGMA user_version = ${version};`);
  return db;
}

const KEY = (n: number) => n.toString(16).padStart(64, '0');

/** Real-looking rows of every status, with JSON content, as 1.0.0 wrote them. */
function insertLegacyRows(db: DatabaseSync, version: number): void {
  const insert = db.prepare(
    `INSERT INTO episode_notes (id, episode_key, episode_id, podcast_id, podcast_title, episode_title,
      feed_url, episode_guid, media_url, published_at, listened_at, duration_sec, status, job_id,
      error_message, summary, highlights_json, tags_json, transcript_json, notes_markdown,
      local_md_filename, cost_micros, cached_hit, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const rows: [number, string, string | null, string | null][] = [
    [1, 'ready', null, null],
    [2, 'pending_backfill', null, null],
    [3, 'failed', null, 'The audio link expired.'],
    [4, 'processing', 'job-4', null],
  ];
  for (const [n, status, jobId, error] of rows) {
    insert.run(
      KEY(n), KEY(n), `ep-${n}`, 'pod-1', 'Members Show', `Episode ${n}`,
      'https://members.example.com/feed.xml?token=t', `guid-${n}`, `https://cdn.example.com/ep${n}.mp3?sig=s`,
      1_700_000_000_000 + n, 1_700_000_100_000 + n, 1800, status, jobId,
      error, status === 'ready' ? 'A summary.' : '', '[{"timeSec":12,"text":"Hello"}]', '["tag"]',
      '[{"startSec":0,"endSec":4,"text":"Hi"}]', status === 'ready' ? '# Notes' : '',
      status === 'ready' ? `episode-${n}.md` : null, status === 'ready' ? 25_000 : null, n % 2, 1_700_000_000_000, 1_700_000_200_000 + n
    );
  }
  db.prepare('INSERT INTO notes_kv (key, value) VALUES (?, ?)').run('pine_notes_prefs_v1', '{"autoCaptureListened":true}');
  if (version >= 4) db.prepare('UPDATE episode_notes SET is_private_feed = 1 WHERE id = ?').run(KEY(1));
}

const columnsOf = (db: DatabaseSync) =>
  (db.prepare('PRAGMA table_info(episode_notes)').all() as { name: string }[]).map((c) => c.name).sort();

describe('Notes database: schema and migrations', () => {
  it('a new database gets every table at the current schema', async () => {
    const raw = new DatabaseSync(':memory:');
    const db = nodeNotesDatabase(raw);
    await migrateNotesDatabase(db);
    assert.equal(await notesSchemaVersion(db), NOTES_SCHEMA_VERSION);
    assert.equal(NOTES_SCHEMA_VERSION, 14);
    assert.ok(columnsOf(raw).includes('private_source_hash'));
    const adCols = (raw.prepare('PRAGMA table_info(ad_timestamps_cache)').all() as { name: string }[]).map((c) => c.name);
    assert.ok(adCols.includes('duration_sec'));
    const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    assert.deepEqual(tables.sort(), [
      'ad_timestamps_cache',
      'credit_topups',
      'dai_alignments',
      'dai_track_alignments',
      'episode_notes',
      'notes_kv',
      'personal_notes',
    ]);
  });

  for (const version of [1, 2, 3, 4, 5]) {
    it(`a schema-${version} database migrates to ${NOTES_SCHEMA_VERSION}, keeping every row`, async () => {
      const raw = legacyDatabase(version);
      insertLegacyRows(raw, version);
      const db = nodeNotesDatabase(raw);
      await migrateNotesDatabase(db);

      assert.equal(await notesSchemaVersion(db), NOTES_SCHEMA_VERSION);
      const fresh = new DatabaseSync(':memory:');
      await migrateNotesDatabase(nodeNotesDatabase(fresh));
      assert.deepEqual(columnsOf(raw), columnsOf(fresh));
      assert.ok(raw.prepare('SELECT COUNT(*) AS n FROM ad_timestamps_cache').get());

      const notes = await selectAllNotes(db);
      assert.equal(notes.length, 4);
      assert.deepEqual(notes.map((n) => n.status).sort(), ['failed', 'pending_backfill', 'processing', 'ready']);
      for (const note of notes) {
        assert.equal(note.privateSourceHash, undefined, note.id);
        assert.deepEqual(note.adSegments, [], note.id);
        assert.deepEqual(note.highlights, [{ timeSec: 12, text: 'Hello' }], note.id);
        assert.equal(note.feedUrl, 'https://members.example.com/feed.xml?token=t', note.id);
      }
      const ready = notes.find((n) => n.status === 'ready')!;
      assert.equal(ready.isPrivateFeed, version >= 4 ? true : undefined);
      assert.equal(ready.localMdFilename, 'episode-1.md');
      assert.equal(ready.costMicros, 25_000);
      assert.equal(notes.find((n) => n.status === 'processing')?.jobId, 'job-4');
      assert.equal(notes.find((n) => n.status === 'failed')?.errorMessage, 'The audio link expired.');
      const raws = raw.prepare('SELECT private_source_hash FROM episode_notes').all() as { private_source_hash: unknown }[];
      assert.ok(raws.every((r) => r.private_source_hash === null));
      assert.deepEqual(raw.prepare('SELECT key, value FROM notes_kv').all().map((r) => ({ ...r })), [
        { key: 'pine_notes_prefs_v1', value: '{"autoCaptureListened":true}' },
      ]);
    });
  }

  it('a step that ran before its version was written runs again without error', async () => {
    // Schema 5's column is there, but the app stopped before recording version 5.
    const raw = legacyDatabase(5);
    raw.exec('PRAGMA user_version = 4;');
    insertLegacyRows(raw, 4);
    const db = nodeNotesDatabase(raw);
    await migrateNotesDatabase(db);
    assert.equal(await notesSchemaVersion(db), NOTES_SCHEMA_VERSION);
    assert.equal((await selectAllNotes(db)).length, 4);
  });

  it('schema step 6 creates personal_notes from v5 and is idempotent', async () => {
    const raw = legacyDatabase(5);
    insertLegacyRows(raw, 5);
    const db = nodeNotesDatabase(raw);
    await migrateNotesDatabase(db);
    await migrateNotesDatabase(db);
    assert.equal(await notesSchemaVersion(db), NOTES_SCHEMA_VERSION);

    const personal = {
      episodeKey: KEY(1),
      markdown: 'My takeaways\n\n- First point',
      podcastTitle: 'Members Show',
      episodeTitle: 'Episode 1',
      feedUrl: 'https://members.example.com/feed.xml',
      artworkUrl: 'https://cdn.example.com/art.jpg',
      publishedAt: 1_700_000_000_001,
      episodeId: 'ep-1',
      podcastId: 'pod-1',
      isPrivateFeed: true,
      createdAt: 1_700_000_300_000,
      updatedAt: 1_700_000_400_000,
    };
    await upsertPersonalNoteRow(db, personal);
    assert.deepEqual(await selectAllPersonalNotes(db), [personal]);

    await deletePersonalNoteRow(db, KEY(1));
    assert.deepEqual(await selectAllPersonalNotes(db), []);
  });

  it('schema step 7 upgrades an early v6 database missing is_private_feed and possible_ad_segments_json', async () => {
    const raw = legacyDatabase(5);
    insertLegacyRows(raw, 5);
    // Simulate a schema-6 database created before is_private_feed existed.
    raw.exec(`
      CREATE TABLE personal_notes (
        episode_key TEXT PRIMARY KEY NOT NULL,
        markdown TEXT NOT NULL,
        podcast_title TEXT NOT NULL,
        episode_title TEXT NOT NULL,
        feed_url TEXT,
        artwork_url TEXT,
        published_at INTEGER NOT NULL DEFAULT 0,
        episode_id TEXT,
        podcast_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      PRAGMA user_version = 6;
    `);
    const db = nodeNotesDatabase(raw);
    await migrateNotesDatabase(db);
    assert.equal(await notesSchemaVersion(db), NOTES_SCHEMA_VERSION);

    const personalCols = (raw.prepare('PRAGMA table_info(personal_notes)').all() as { name: string }[]).map((c) => c.name);
    assert.ok(personalCols.includes('is_private_feed'));
    const adCacheCols = (raw.prepare('PRAGMA table_info(ad_timestamps_cache)').all() as { name: string }[]).map((c) => c.name);
    assert.ok(adCacheCols.includes('possible_ad_segments_json'));
    assert.ok(adCacheCols.includes('duration_sec'));

    await upsertPersonalNoteRow(db, {
      episodeKey: KEY(2),
      markdown: 'Upgraded note',
      podcastTitle: 'Show',
      episodeTitle: 'Ep 2',
      publishedAt: 1_700_000_000_000,
      isPrivateFeed: true,
      createdAt: 1_700_000_100_000,
      updatedAt: 1_700_000_200_000,
    });
    const loaded = await selectAllPersonalNotes(db);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].isPrivateFeed, true);
  });

  it('schema step 12 adds dai_track_alignments while preserving existing schema-11 dai_alignments rows', async () => {
    const raw = new DatabaseSync(':memory:');
    const db = nodeNotesDatabase(raw);
    await migrateNotesDatabase(db);
    raw.exec(`
      INSERT INTO dai_alignments (episode_key, content_hash, anchors_id, version, status, coverage, ad_segments_json, possible_ad_segments_json, attempts, updated_at)
      VALUES ('${KEY(1)}', '${KEY(2)}', 'anchors-v1', 1, 'aligned', 0.92, '[{"startSec":0,"endSec":30}]', '[]', 1, 1700000000000);
      DROP TABLE dai_track_alignments;
      PRAGMA user_version = 11;
    `);
    await migrateNotesDatabase(db);
    assert.equal(await notesSchemaVersion(db), NOTES_SCHEMA_VERSION);
    const v1Rows = raw.prepare('SELECT episode_key, anchors_id, status FROM dai_alignments').all() as {
      episode_key: string;
      anchors_id: string;
      status: string;
    }[];
    assert.deepEqual(
      v1Rows.map((r) => ({ ...r })),
      [{ episode_key: KEY(1), anchors_id: 'anchors-v1', status: 'aligned' }]
    );
    const v2Cols = (raw.prepare('PRAGMA table_info(dai_track_alignments)').all() as { name: string }[]).map((c) => c.name);
    assert.ok(v2Cols.includes('track_sha256'));
    assert.ok(v2Cols.includes('timeline_digest'));
    assert.ok(v2Cols.includes('ad_library_sha256'));
    assert.ok(v2Cols.includes('show_runs_json'));
    // Idempotent if version 11 runs again after the table already exists.
    raw.exec('PRAGMA user_version = 11;');
    await migrateNotesDatabase(db);
    assert.equal(await notesSchemaVersion(db), NOTES_SCHEMA_VERSION);
    assert.equal((raw.prepare('SELECT COUNT(*) AS n FROM dai_alignments').get() as { n: number }).n, 1);
  });

  it('a current database is left as it is', async () => {
    const raw = new DatabaseSync(':memory:');
    const db = nodeNotesDatabase(raw);
    await migrateNotesDatabase(db);
    insertLegacyRows(raw, 5);
    await migrateNotesDatabase(db);
    assert.equal((await selectAllNotes(db)).length, 4);
  });
});

/** A note with every stored field set to a value no default gives. */
function fullNote(overrides: Partial<EpisodeNote> = {}): EpisodeNote {
  return {
    id: KEY(9),
    episodeKey: KEY(9),
    episodeId: 'ep-9',
    podcastId: 'pod-9',
    podcastTitle: 'Show',
    episodeTitle: 'Episode 9',
    artworkUrl: 'https://cdn.example.com/art.jpg',
    feedUrl: 'https://members.example.com/feed.xml?token=t',
    episodeGuid: 'guid-9',
    mediaUrl: 'https://cdn.example.com/t/abc/ep9.mp3',
    transcriptUrl: 'https://cdn.example.com/ep9.vtt',
    publishedAt: 1_700_000_000_009,
    listenedAt: 1_700_000_100_009,
    durationSec: 3600,
    status: 'ready',
    jobId: 'job-9',
    provider: 'provider-a',
    etaSeconds: 42,
    errorMessage: 'An earlier error.',
    summary: 'A summary.',
    highlights: [{ timeSec: 12, text: 'Hello' }],
    booksAndTools: ['A Book'],
    peopleAndOrgs: ['A Person'],
    links: [{ label: 'Site', url: 'https://example.com' }],
    figuresAndQuotes: [{ text: 'A quote.', speaker: 'Host', timeSec: 30 }],
    tags: ['tag'],
    transcript: [{ startSec: 0, endSec: 4, speaker: 'Host', text: 'Hi' }],
    adSegments: [{ startSec: 60, endSec: 120, sponsor: 'Sponsor', confidence: 0.9, source: 'ai' }],
    measuredDurationSec: 3645.25,
    notesMarkdown: '# Notes',
    localMdFilename: 'episode-9.md',
    costMicros: 25_000,
    cachedHit: true,
    isPrivateFeed: true,
    privateSourceHash: 'a'.repeat(64),
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_200_000,
    ...overrides,
  };
}

async function freshDatabase(): Promise<NotesDatabase> {
  const db = nodeNotesDatabase(new DatabaseSync(':memory:'));
  await migrateNotesDatabase(db);
  return db;
}

describe('Notes database: rows', () => {
  it('round-trips every stored column', async () => {
    const db = await freshDatabase();
    const note = fullNote();
    await upsertNoteRow(db, note);
    assert.deepEqual(await selectNote(db, note.episodeKey), note);
    assert.deepEqual(await selectNote(db, 'ep-9'), note, 'found by its library episode ID');
    const publicNote = fullNote({ isPrivateFeed: false, privateSourceHash: undefined, cachedHit: false });
    await upsertNoteRow(db, publicNote);
    assert.equal((await selectNote(db, note.id))?.isPrivateFeed, false);
  });

  it('keeps the first private source a note was sent with', async () => {
    const db = await freshDatabase();
    await upsertNoteRow(db, fullNote({ privateSourceHash: undefined }));
    assert.equal((await selectNote(db, KEY(9)))?.privateSourceHash, undefined);
    await upsertNoteRow(db, fullNote({ privateSourceHash: 'a'.repeat(64) }));
    await upsertNoteRow(db, fullNote({ privateSourceHash: 'b'.repeat(64) }));
    await upsertNoteRow(db, fullNote({ privateSourceHash: undefined }));
    assert.equal((await selectNote(db, KEY(9)))?.privateSourceHash, 'a'.repeat(64));
  });

  it('keeps what a later capture does not know, and takes what it does', async () => {
    const db = await freshDatabase();
    await upsertNoteRow(db, fullNote());
    const unknown = fullNote({
      episodeId: undefined,
      podcastId: undefined,
      artworkUrl: undefined,
      transcriptUrl: undefined,
      publishedAt: 0,
      listenedAt: 0,
      durationSec: 0,
      localMdFilename: undefined,
      costMicros: undefined,
      isPrivateFeed: undefined,
      status: 'failed',
      jobId: undefined,
      mediaUrl: 'https://cdn.example.com/t/new/ep9.mp3',
    });
    await upsertNoteRow(db, unknown);
    const stored = await selectNote(db, KEY(9));
    assert.deepEqual(stored, { ...fullNote(), status: 'failed', jobId: undefined, mediaUrl: unknown.mediaUrl });
  });

  it('reads an unknown status as waiting for backfill, and bad JSON as empty', async () => {
    const raw = new DatabaseSync(':memory:');
    const db = nodeNotesDatabase(raw);
    await migrateNotesDatabase(db);
    await upsertNoteRow(db, fullNote());
    raw.exec(`UPDATE episode_notes SET status = 'archived', tags_json = '{not json', ad_segments_json = 'null'`);
    const note = await selectNote(db, KEY(9));
    assert.equal(note?.status, 'pending_backfill');
    assert.deepEqual(note?.tags, []);
    assert.deepEqual(note?.adSegments, []);
  });

  it('persists personal_notes edits even when device clock jumps backward', async () => {
    const db = await freshDatabase();
    const initial = {
      episodeKey: KEY(10),
      markdown: 'Saved while clock was ahead',
      podcastTitle: 'Clock Show',
      episodeTitle: 'Episode 10',
      feedUrl: 'https://feeds.example.com/clock.xml',
      publishedAt: 1_700_000_000_000,
      createdAt: 1_999_999_000_000,
      updatedAt: 2_000_000_000_000,
    };
    await upsertPersonalNoteRow(db, initial);

    // Simulate NTP/timezone/manual clock stepping backward behind stored updated_at.
    await upsertPersonalNoteRow(db, {
      ...initial,
      markdown: 'Edited after backward clock skew',
      updatedAt: 1_700_000_500_000,
    });

    const loaded = await selectPersonalNote(db, KEY(10));
    assert.ok(loaded);
    assert.equal(loaded.markdown, 'Edited after backward clock skew');
    assert.equal(loaded.updatedAt, 2_000_000_000_000, 'updated_at stays monotonically non-decreasing');
  });

  it('schema step 8 adds nullable duration_sec to ad_timestamps_cache from v7 without losing rows', async () => {
    const raw = legacyDatabase(5);
    insertLegacyRows(raw, 5);
    raw.exec(`
      CREATE TABLE personal_notes (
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
      CREATE TABLE credit_topups (
        id TEXT PRIMARY KEY NOT NULL,
        amount_micros INTEGER NOT NULL,
        method TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      ALTER TABLE ad_timestamps_cache ADD COLUMN possible_ad_segments_json TEXT NOT NULL DEFAULT '[]';
      INSERT INTO ad_timestamps_cache (cache_key, key_type, ad_segments_json, possible_ad_segments_json, updated_at)
      VALUES ('${KEY(3)}', 'episodeKey', '[{"startSec":60,"endSec":100,"confidence":0.9}]', '[]', 1700000000000);
      PRAGMA user_version = 7;
    `);
    const db = nodeNotesDatabase(raw);
    await migrateNotesDatabase(db);
    assert.equal(await notesSchemaVersion(db), NOTES_SCHEMA_VERSION);

    const row = raw
      .prepare('SELECT cache_key, duration_sec FROM ad_timestamps_cache WHERE cache_key = ?')
      .get(KEY(3)) as { cache_key: string; duration_sec: number | null };
    assert.equal(row.cache_key, KEY(3));
    assert.equal(row.duration_sec, null);

    raw
      .prepare(
        `INSERT INTO ad_timestamps_cache (cache_key, key_type, ad_segments_json, possible_ad_segments_json, duration_sec, updated_at)
         VALUES (?, 'episodeKey', '[]', '[]', ?, ?)`
      )
      .run(KEY(4), 3612.5, 1_700_000_000_001);
    const saved = raw
      .prepare('SELECT duration_sec FROM ad_timestamps_cache WHERE cache_key = ?')
      .get(KEY(4)) as { duration_sec: number };
    assert.equal(saved.duration_sec, 3612.5);
  });

  it('throws if personal_notes upsert modifies zero rows', async () => {
    const fakeDb: NotesDatabase = {
      execAsync: async () => {},
      runAsync: async () => ({ changes: 0 }),
      getFirstAsync: async () => null,
      getAllAsync: async () => [],
    };
    await assert.rejects(
      upsertPersonalNoteRow(fakeDb, {
        episodeKey: KEY(11),
        markdown: 'Should fail loudly',
        podcastTitle: 'Show',
        episodeTitle: 'Ep',
        publishedAt: 0,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
      }),
      /Failed to persist personal note/
    );
  });
});

/** A schema-7 database as 1.0.2 left it: every table, no ad-time lengths. */
function v7Database(): DatabaseSync {
  const raw = legacyDatabase(5);
  insertLegacyRows(raw, 5);
  raw.exec(`
    CREATE TABLE personal_notes (
      episode_key TEXT PRIMARY KEY NOT NULL, markdown TEXT NOT NULL, podcast_title TEXT NOT NULL,
      episode_title TEXT NOT NULL, feed_url TEXT, artwork_url TEXT, published_at INTEGER NOT NULL DEFAULT 0,
      episode_id TEXT, podcast_id TEXT, is_private_feed INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE credit_topups (
      id TEXT PRIMARY KEY NOT NULL, amount_micros INTEGER NOT NULL, method TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    ALTER TABLE ad_timestamps_cache ADD COLUMN possible_ad_segments_json TEXT NOT NULL DEFAULT '[]';
    PRAGMA user_version = 7;
  `);
  return raw;
}

/** 1.0.2's ad-time write: it knows no length, and leaves the one stored. */
function legacyAdTimesWrite(raw: DatabaseSync, key: string, segmentsJson: string, updatedAt: number): void {
  raw
    .prepare(
      `INSERT INTO ad_timestamps_cache (cache_key, key_type, ad_segments_json, possible_ad_segments_json, updated_at)
       VALUES (?, 'episodeKey', ?, '[]', ?)
       ON CONFLICT(cache_key) DO UPDATE SET
         key_type = excluded.key_type,
         ad_segments_json = excluded.ad_segments_json,
         possible_ad_segments_json = excluded.possible_ad_segments_json,
         updated_at = excluded.updated_at`
    )
    .run(key, segmentsJson, updatedAt);
}

/** A database as 1.0.6 left it: schema 13, whose ad-times rows carry no mark. */
async function schema13Database(): Promise<DatabaseSync> {
  const raw = new DatabaseSync(':memory:');
  await migrateNotesDatabase(nodeNotesDatabase(raw));
  raw.exec('ALTER TABLE ad_timestamps_cache DROP COLUMN checked_updated_at; PRAGMA user_version = 13;');
  return raw;
}

const episodeRow = (key: string, updatedAt: number) => ({
  key,
  type: 'episodeKey' as const,
  adSegments: [{ startSec: 120, endSec: 165, confidence: 0.95, source: 'ai' as const }],
  possibleAdSegments: [],
  durationSec: 3600,
  updatedAt,
});

const LATER_CUT_ADS = '[{"startSec":300,"endSec":345,"confidence":0.95}]';

describe('1.0.3 review: ad times keep the length of their own cut (Astra F12, F13)', () => {
  it('a first launch stopped before its version was written gets every column on the next launch (F13)', async () => {
    const raw = v7Database();
    raw.exec('PRAGMA user_version = 0;');
    const db = nodeNotesDatabase(raw);
    await migrateNotesDatabase(db);
    assert.equal(await notesSchemaVersion(db), NOTES_SCHEMA_VERSION);
    const fresh = new DatabaseSync(':memory:');
    await migrateNotesDatabase(nodeNotesDatabase(fresh));
    assert.deepEqual(columnsOf(raw), columnsOf(fresh));
    const adCols = (table: DatabaseSync) =>
      (table.prepare('PRAGMA table_info(ad_timestamps_cache)').all() as { name: string }[]).map((c) => c.name).sort();
    assert.deepEqual(adCols(raw), adCols(fresh));
    assert.equal((await selectAllNotes(db)).length, 4);
  });

  it('a schema-8 database from the first 1.0.3 build gets the later columns, keeping its rows (round 2: Astra F1, DeepSeek F1)', async () => {
    const raw = v7Database();
    raw.exec(`
      ALTER TABLE ad_timestamps_cache ADD COLUMN duration_sec REAL;
      INSERT INTO ad_timestamps_cache (cache_key, key_type, ad_segments_json, possible_ad_segments_json, duration_sec, updated_at)
      VALUES ('${KEY(6)}', 'episodeKey', '[{"startSec":60,"endSec":100,"confidence":0.9}]', '[]', 3600, 1700000000000);
      PRAGMA user_version = 8;
    `);
    const db = nodeNotesDatabase(raw);
    await migrateNotesDatabase(db);
    assert.equal(await notesSchemaVersion(db), NOTES_SCHEMA_VERSION);
    const fresh = new DatabaseSync(':memory:');
    await migrateNotesDatabase(nodeNotesDatabase(fresh));
    assert.deepEqual(columnsOf(raw), columnsOf(fresh));
    const adCols = (table: DatabaseSync) =>
      (table.prepare('PRAGMA table_info(ad_timestamps_cache)').all() as { name: string }[]).map((c) => c.name).sort();
    assert.deepEqual(adCols(raw), adCols(fresh));

    assert.equal((await selectAllNotes(db)).length, 4);
    await upsertNoteRow(db, fullNote());
    assert.equal((await selectNote(db, KEY(9)))?.measuredDurationSec, 3645.25);
    const cached = await selectCachedAdTimestamps(db);
    assert.equal(cached.byEpisodeKey[KEY(6)]?.length, 1);
    // That build stamped no length: unknown, so its ads stay manual.
    assert.equal(cached.durationSecByEpisodeKey[KEY(6)], undefined);
  });

  it('a length 1.0.2 cannot see is dropped when 1.0.2 replaces the ad times (F12)', async () => {
    const raw = new DatabaseSync(':memory:');
    const db = nodeNotesDatabase(raw);
    await migrateNotesDatabase(db);
    const ad = { startSec: 120, endSec: 165, confidence: 0.95, source: 'ai' as const };
    await upsertAdTimestampsRow(db, {
      key: KEY(5),
      type: 'episodeKey',
      adSegments: [ad],
      possibleAdSegments: [],
      durationSec: 3600,
      updatedAt: 1_700_000_000_000,
    });
    assert.equal((await selectCachedAdTimestamps(db)).durationSecByEpisodeKey[KEY(5)], 3600);

    legacyAdTimesWrite(raw, KEY(5), LATER_CUT_ADS, 1_700_000_500_000);
    const cached = await selectCachedAdTimestamps(db);
    assert.equal(cached.byEpisodeKey[KEY(5)]?.[0].startSec, 300);
    assert.equal(cached.durationSecByEpisodeKey[KEY(5)], undefined);
  });

  it('ad times saved before schema 14 are to be asked for once more; rows written since are not (ADR-061)', async () => {
    const raw = await schema13Database();
    legacyAdTimesWrite(raw, KEY(5), LATER_CUT_ADS, 1_700_000_000_000);
    const db = nodeNotesDatabase(raw);
    await migrateNotesDatabase(db);
    const old = await selectCachedAdTimestamps(db);
    assert.equal(old.byEpisodeKey[KEY(5)]?.[0].startSec, 300, 'the old times stay in use');
    assert.deepEqual(old.renewEpisodeKeys, [KEY(5)]);

    await upsertAdTimestampsRow(db, episodeRow(KEY(5), 1_700_000_100_000));
    await upsertAdTimestampsRow(db, episodeRow(KEY(6), 1_700_000_100_000));
    assert.deepEqual((await selectCachedAdTimestamps(db)).renewEpisodeKeys, []);
    // Running the step again (a launch stopped before its version was written) asks for nothing twice.
    raw.exec('PRAGMA user_version = 13;');
    await migrateNotesDatabase(db);
    assert.deepEqual((await selectCachedAdTimestamps(db)).renewEpisodeKeys, []);
  });

  it('a downgrade and an upgrade keep what is done, and ask again only for what 1.0.6 wrote (ADR-061)', async () => {
    const raw = new DatabaseSync(':memory:');
    const db = nodeNotesDatabase(raw);
    await migrateNotesDatabase(db);
    for (const n of [5, 6]) await upsertAdTimestampsRow(db, episodeRow(KEY(n), 1_700_000_000_000));
    // 1.0.6 on the newer schema: it rewrites one row and adds one, without seeing the mark.
    legacyAdTimesWrite(raw, KEY(6), LATER_CUT_ADS, 1_700_000_500_000);
    legacyAdTimesWrite(raw, KEY(7), LATER_CUT_ADS, 1_700_000_500_000);
    await migrateNotesDatabase(db);
    assert.deepEqual((await selectCachedAdTimestamps(db)).renewEpisodeKeys.sort(), [KEY(6), KEY(7)].sort());
  });

  it('never asks again for an exact audio-file match, and removes only the named episode (ADR-061)', async () => {
    const raw = await schema13Database();
    const hash = 'a'.repeat(64);
    legacyAdTimesWrite(raw, hash, LATER_CUT_ADS, 1);
    raw.exec("UPDATE ad_timestamps_cache SET key_type = 'audioHash'");
    legacyAdTimesWrite(raw, KEY(5), LATER_CUT_ADS, 1);
    legacyAdTimesWrite(raw, KEY(6), LATER_CUT_ADS, 1);
    const db = nodeNotesDatabase(raw);
    await migrateNotesDatabase(db);
    await deleteEpisodeAdTimestampsRow(db, KEY(5));
    const cached = await selectCachedAdTimestamps(db);
    assert.deepEqual(cached.renewEpisodeKeys, [KEY(6)]);
    assert.equal(cached.byAudioHash[hash]?.length, 1);
  });

  it("a note's measured length is dropped when 1.0.2 rewrites the note (F12)", async () => {
    const raw = new DatabaseSync(':memory:');
    const db = nodeNotesDatabase(raw);
    await migrateNotesDatabase(db);
    await upsertNoteRow(db, fullNote());
    assert.equal((await selectNote(db, KEY(9)))?.measuredDurationSec, 3645.25);

    raw
      .prepare('UPDATE episode_notes SET ad_segments_json = ?, updated_at = ? WHERE id = ?')
      .run(LATER_CUT_ADS, 1_700_000_900_000, KEY(9));
    const note = await selectNote(db, KEY(9));
    assert.equal(note?.adSegments?.[0].startSec, 300);
    assert.equal(note?.measuredDurationSec, undefined);
  });

  it("a note keeps its possible ads in its own row, until 1.0.2 rewrites the note (round 2: Astra F3)", async () => {
    const raw = new DatabaseSync(':memory:');
    const db = nodeNotesDatabase(raw);
    await migrateNotesDatabase(db);
    const possible = { startSec: 195, endSec: 255, confidence: 0.6 };
    await upsertNoteRow(db, fullNote({ possibleAdSegments: [possible] }));
    assert.deepEqual((await selectNote(db, KEY(9)))?.possibleAdSegments, [possible]);
    // A note without a measured length keeps its possible ads too.
    await upsertNoteRow(db, fullNote({ measuredDurationSec: undefined, possibleAdSegments: [possible] }));
    assert.deepEqual((await selectNote(db, KEY(9)))?.possibleAdSegments, [possible]);

    raw
      .prepare('UPDATE episode_notes SET ad_segments_json = ?, updated_at = ? WHERE id = ?')
      .run(LATER_CUT_ADS, 1_700_000_900_000, KEY(9));
    assert.equal((await selectNote(db, KEY(9)))?.possibleAdSegments, undefined);
  });

  it('schema step 13 adds idx_episode_notes_episode_id and widens idx_episode_notes_listened for both fresh and upgraded DBs', async () => {
    const checkIndexesAndPlans = (raw: DatabaseSync) => {
      const idxNames = (
        raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]
      ).map((r) => r.name);
      assert.ok(idxNames.includes('idx_episode_notes_episode_id'));
      assert.ok(idxNames.includes('idx_episode_notes_listened'));

      const listenedCols = (
        raw.prepare('PRAGMA index_info(idx_episode_notes_listened)').all() as { name: string }[]
      ).map((c) => c.name);
      assert.deepEqual(listenedCols, ['listened_at', 'published_at', 'created_at']);

      const plan = (sql: string) =>
        (raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[])
          .map((r) => r.detail)
          .join(' | ');
      const selectNotePlan = plan(
        'SELECT * FROM episode_notes WHERE id = ? OR episode_key = ? OR episode_id = ? LIMIT 1'
      );
      assert.doesNotMatch(selectNotePlan, /\bSCAN episode_notes\b/);
      assert.match(selectNotePlan, /idx_episode_notes_episode_id/);

      const selectAllPlan = plan(
        'SELECT * FROM episode_notes ORDER BY listened_at DESC, published_at DESC, created_at DESC'
      );
      assert.match(selectAllPlan, /idx_episode_notes_listened/);
      assert.doesNotMatch(selectAllPlan, /TEMP B-TREE/);
    };

    // Fresh database
    const fresh = new DatabaseSync(':memory:');
    await migrateNotesDatabase(nodeNotesDatabase(fresh));
    assert.equal(await notesSchemaVersion(nodeNotesDatabase(fresh)), NOTES_SCHEMA_VERSION);
    checkIndexesAndPlans(fresh);

    // Upgrade from v12 with old 2-column idx_episode_notes_listened and no episode_id index
    const upgraded = new DatabaseSync(':memory:');
    const db = nodeNotesDatabase(upgraded);
    await migrateNotesDatabase(db);
    await upsertNoteRow(db, fullNote());
    upgraded.exec(`
      DROP INDEX IF EXISTS idx_episode_notes_episode_id;
      DROP INDEX IF EXISTS idx_episode_notes_listened;
      CREATE INDEX idx_episode_notes_listened ON episode_notes(listened_at DESC, published_at DESC);
      PRAGMA user_version = 12;
    `);
    await migrateNotesDatabase(db);
    assert.equal(await notesSchemaVersion(db), NOTES_SCHEMA_VERSION);
    checkIndexesAndPlans(upgraded);
    assert.equal((await selectNote(db, KEY(9)))?.id, KEY(9));
  });
});

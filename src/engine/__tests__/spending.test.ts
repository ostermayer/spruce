import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { EpisodeNote } from '../notes/notesModel';
import {
  migrateNotesDatabase,
  NOTES_SCHEMA_VERSION,
  NotesBindValue,
  NotesDatabase,
  notesSchemaVersion,
} from '../notes/notesSchema';
import {
  formatMonthHeading,
  insertCreditTopup,
  normalizeCreditTopupMethod,
  selectCreditTopups,
  spendingByMonth,
  topupMethodLabel,
} from '../notes/spending';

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

function makeNote(overrides: Partial<EpisodeNote> = {}): EpisodeNote {
  return {
    id: 'k1',
    episodeKey: 'k1',
    podcastTitle: 'Tech Show',
    episodeTitle: 'Episode 1',
    feedUrl: 'https://example.com/feed.xml',
    episodeGuid: 'g1',
    mediaUrl: 'https://example.com/ep1.mp3',
    publishedAt: 1_700_000_000_000,
    listenedAt: 1_700_000_000_000,
    durationSec: 1800,
    status: 'ready',
    summary: '',
    highlights: [],
    booksAndTools: [],
    peopleAndOrgs: [],
    links: [],
    figuresAndQuotes: [],
    tags: [],
    transcript: [],
    adSegments: [],
    notesMarkdown: '',
    createdAt: Date.UTC(2026, 2, 10, 12, 0, 0),
    updatedAt: Date.UTC(2026, 2, 10, 12, 0, 0),
    ...overrides,
  };
}

describe('spendingByMonth', () => {
  it('groups costs by local month newest first', () => {
    const notes = [
      makeNote({ episodeKey: 'jan1', episodeTitle: 'Jan Ep', costMicros: 20_000, createdAt: Date.UTC(2026, 0, 15, 18, 0) }),
      makeNote({ episodeKey: 'mar1', episodeTitle: 'Mar Ep 1', costMicros: 35_000, createdAt: Date.UTC(2026, 2, 5, 18, 0) }),
      makeNote({ episodeKey: 'mar2', episodeTitle: 'Mar Ep 2', costMicros: 15_000, createdAt: Date.UTC(2026, 2, 20, 18, 0) }),
    ];
    const months = spendingByMonth(notes, 'UTC');
    assert.equal(months.length, 2);
    assert.equal(months[0].month, '2026-03');
    assert.equal(months[0].totalMicros, 50_000);
    assert.deepEqual(months[0].episodes.map((e) => e.episodeKey), ['mar2', 'mar1']);
    assert.equal(months[1].month, '2026-01');
    assert.equal(months[1].totalMicros, 20_000);
    assert.equal(formatMonthHeading('2026-03'), 'March 2026');
  });

  it('skips notes without a cost or with zero cost', () => {
    const notes = [
      makeNote({ episodeKey: 'none', costMicros: undefined }),
      makeNote({ episodeKey: 'zero', costMicros: 0 }),
      makeNote({ episodeKey: 'neg', costMicros: -100 }),
      makeNote({ episodeKey: 'paid', costMicros: 12_500 }),
    ];
    const months = spendingByMonth(notes, 'UTC');
    assert.equal(months.length, 1);
    assert.equal(months[0].totalMicros, 12_500);
    assert.equal(months[0].episodes.length, 1);
    assert.equal(months[0].episodes[0].episodeKey, 'paid');
  });

  it('a note at 23:30 on Jan 31 in Los Angeles counts in January', () => {
    // 2026-01-31 23:30 PST = 2026-02-01 07:30 UTC
    const jan31LateLa = Date.UTC(2026, 1, 1, 7, 30, 0);
    const note = makeNote({
      episodeKey: 'la-late',
      costMicros: 30_000,
      createdAt: jan31LateLa,
    });
    const laMonths = spendingByMonth([note], 'America/Los_Angeles');
    assert.equal(laMonths.length, 1);
    assert.equal(laMonths[0].month, '2026-01');

    const utcMonths = spendingByMonth([note], 'UTC');
    assert.equal(utcMonths[0].month, '2026-02');
  });

  it('includes Ask Your Notes extra charges in the same monthly breakdown', () => {
    const note = makeNote({
      episodeKey: 'ep1',
      costMicros: 20_000,
      createdAt: Date.UTC(2026, 4, 2, 12, 0),
    });
    const months = spendingByMonth([note], 'UTC', [
      {
        id: 'ask-1',
        title: 'Ask Your Notes',
        showTitle: 'Notes Search',
        costMicros: 1_500,
        at: Date.UTC(2026, 4, 3, 12, 0),
      },
    ]);
    assert.equal(months.length, 1);
    assert.equal(months[0].totalMicros, 21_500);
    assert.equal(months[0].episodes[0].title, 'Ask Your Notes');
  });

  it('includes paid MP3 audio clip charges in the same monthly breakdown', () => {
    const note = makeNote({
      episodeKey: 'ep1',
      costMicros: 20_000,
      createdAt: Date.UTC(2026, 4, 2, 12, 0),
    });
    const months = spendingByMonth([note], 'UTC', [
      {
        id: 'ask:1:0',
        title: 'Ask Your Notes',
        showTitle: 'Notes Search',
        costMicros: 1_500,
        at: Date.UTC(2026, 4, 3, 12, 0),
      },
      {
        id: 'clip:2:1',
        title: 'Audio Clip: Best Moment',
        showTitle: 'Tech Show',
        costMicros: 2_500,
        at: Date.UTC(2026, 4, 4, 12, 0),
      },
    ]);
    assert.equal(months.length, 1);
    assert.equal(months[0].totalMicros, 24_000);
    assert.deepEqual(
      months[0].episodes.map((e) => e.episodeKey),
      ['clip:2:1', 'ask:1:0', 'ep1']
    );
    assert.equal(months[0].episodes[0].title, 'Audio Clip: Best Moment');
  });
});

describe('credit_topups schema step 7', () => {
  it('schema step 7 is idempotent', async () => {
    const raw = new DatabaseSync(':memory:');
    const db = nodeNotesDatabase(raw);
    await migrateNotesDatabase(db);
    await migrateNotesDatabase(db);
    assert.equal(await notesSchemaVersion(db), NOTES_SCHEMA_VERSION);
    assert.equal(NOTES_SCHEMA_VERSION, 7);
    const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    assert.ok(tables.includes('credit_topups'));
  });

  it('the same top-up id records once', async () => {
    const raw = new DatabaseSync(':memory:');
    const db = nodeNotesDatabase(raw);
    await migrateNotesDatabase(db);

    await insertCreditTopup(db, {
      id: 'ln:inv-123',
      amountMicros: 5_000_000,
      method: 'lightning',
      createdAt: 1_700_000_100_000,
    });
    await insertCreditTopup(db, {
      id: 'ln:inv-123',
      amountMicros: 9_999_999,
      method: 'lightning',
      createdAt: 1_700_000_200_000,
    });
    await insertCreditTopup(db, {
      id: 'iap:tx-456',
      amountMicros: 10_000_000,
      method: 'app_store',
      createdAt: 1_700_000_300_000,
    });

    const loaded = await selectCreditTopups(db);
    assert.equal(loaded.length, 2);
    assert.equal(loaded[0].id, 'iap:tx-456');
    assert.equal(loaded[0].amountMicros, 10_000_000);
    assert.equal(loaded[0].method, 'app_store');
    assert.equal(loaded[1].id, 'ln:inv-123');
    assert.equal(loaded[1].amountMicros, 5_000_000);
    assert.equal(loaded[1].method, 'lightning');
  });

  it('persists and reads back google_play top-ups alongside app_store and lightning', async () => {
    const raw = new DatabaseSync(':memory:');
    const db = nodeNotesDatabase(raw);
    await migrateNotesDatabase(db);

    await insertCreditTopup(db, {
      id: 'ln:inv-1',
      amountMicros: 5_000_000,
      method: 'lightning',
      createdAt: 1_700_000_100_000,
    });
    await insertCreditTopup(db, {
      id: 'iap:tx-ios-2',
      amountMicros: 10_000_000,
      method: 'app_store',
      createdAt: 1_700_000_200_000,
    });
    await insertCreditTopup(db, {
      id: 'iap:GPA.3311-2233-4455-66778',
      amountMicros: 25_000_000,
      method: 'google_play',
      createdAt: 1_700_000_300_000,
    });
    // Duplicate Google Play purchase id is ignored idempotently
    await insertCreditTopup(db, {
      id: 'iap:GPA.3311-2233-4455-66778',
      amountMicros: 1_000_000,
      method: 'google_play',
      createdAt: 1_700_000_400_000,
    });

    const loaded = await selectCreditTopups(db);
    assert.equal(loaded.length, 3);
    assert.deepEqual(
      loaded.map((t) => ({ id: t.id, amountMicros: t.amountMicros, method: t.method })),
      [
        { id: 'iap:GPA.3311-2233-4455-66778', amountMicros: 25_000_000, method: 'google_play' },
        { id: 'iap:tx-ios-2', amountMicros: 10_000_000, method: 'app_store' },
        { id: 'ln:inv-1', amountMicros: 5_000_000, method: 'lightning' },
      ]
    );

    assert.equal(normalizeCreditTopupMethod('google_play'), 'google_play');
    assert.equal(normalizeCreditTopupMethod('app_store'), 'app_store');
    assert.equal(normalizeCreditTopupMethod('lightning'), 'lightning');
    assert.equal(normalizeCreditTopupMethod('unknown'), 'lightning');
    assert.equal(topupMethodLabel('google_play'), 'Google Play');
    assert.equal(topupMethodLabel('app_store'), 'App Store');
    assert.equal(topupMethodLabel('lightning'), 'Lightning');
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_PODCAST_SETTINGS, Episode, Podcast } from '../../models/types';
import {
  ArchivedEpisodeItem,
  computeEpisodeIdHash,
  computeEpisodeKey,
  computePrivateEpisodeKey,
  DEFAULT_ARCHIVE_PREFERENCES,
  isPodcastExcludedFromNotes,
  normalizeArchivedEpisodeItem,
  normalizeArchivePreferences,
  normalizeExcludedFeedUrls,
  NotesApiError,
  privateSourceUrl,
} from '../notes/notesModel';
import {
  foldForSearch,
  groupArchiveShows,
  keepLocalArchiveDetails,
  recentlyArchived,
  searchArchive,
  UNKNOWN_SHOW_TITLE,
} from '../notes/archiveShows';
import {
  allShows,
  anyShowExpanded,
  EXPAND_ALL_MAX_EPISODES,
  expandShow,
  initialShowExpansion,
  isShowExpanded,
  toggleShow,
} from '../notes/archiveBrowseState';
import {
  archiveDeletePrompts,
  archiveDeleteRetryDelayMs,
  bulkDeleteFailureNotice,
  runSequentially,
} from '../notes/archiveDeletion';
import {
  buildRestoredEpisode,
  carryLiveChapters,
  importedRestoreDescription,
  indexLibraryEpisodesByArchiveKey,
  planArchiveRestore,
  RESTORED_IN_SHOW_DESCRIPTION,
  restoredMimeType,
  restoredPublishDate,
  shouldRetryWithFreshLink,
  withRestoredDownload,
} from '../notes/archiveRestore';
import {
  ARCHIVE_LINK_MIN_AGE_MS,
  archiveKeyForEpisode,
  archiveRecoveryKey,
  buildArchivePlaybackEpisode,
  noteKeyForEpisode,
} from '../notes/archivePlayback';
import {
  captureEpisodeKey,
  findArchivedCopy,
  findLibraryEpisodeForArchive,
  libraryEpisodeKey,
  ownsAudioKeyCopy,
  ownsAudioOnlyCopy,
  restoredCopyArchiveKey,
  restoredEpisodeGuid,
} from '../notes/archiveIdentity';
import { archiveStoreIdentity, buildArchiveStoreInput } from '../notes/captureKeys';
import { findArchivedCopyForCapture, findCopyBeforeArchiving } from '../notes/captureArchiveMatch';
import { getNotesCaptureBlock, isArchiveCopyCapture } from '../notes/noteCapture';
import { archiveLibrary, libraryShowsForCopies } from '../notes/archiveLibrary';
import { sameEpisodeIdentity } from '../notes/archiveCopyIndex';
import { buildBacklogIndex, countsAsUnplayed, isBacklogEpisode } from '../library/backlog';
import { createBuiltInPlaylists, evaluatePlaylist } from '../playlists/smartPlaylistEngine';

const DAY_MS = 86_400_000;
const NOW = 1_900_000_000_000;
const SUBSCRIBED_AT = NOW - 30 * DAY_MS;

function podcast(id: string, title: string, overrides: Partial<Podcast> = {}): Podcast {
  return {
    id,
    feedUrl: `https://feeds.example.com/${id}.xml`,
    title,
    author: '',
    description: '',
    artworkUrl: `https://img.example.com/${id}.jpg`,
    categories: [],
    explicit: false,
    lastRefreshedAt: SUBSCRIBED_AT,
    subscribedAt: SUBSCRIBED_AT,
    settings: { ...DEFAULT_PODCAST_SETTINGS },
    ...overrides,
  };
}

function episode(id: string, podcastId: string, pubDate: number, overrides: Partial<Episode> = {}): Episode {
  return {
    id,
    podcastId,
    guid: `guid-${id}`,
    title: `Episode ${id}`,
    description: '',
    pubDate,
    durationMs: 3_600_000,
    positionMs: 0,
    mediaUrl: `https://cdn.example.com/${id}.mp3`,
    mediaType: 'audio',
    mimeType: 'audio/mpeg',
    fileSizeBytes: 1,
    isPlayed: false,
    isStarred: false,
    downloadStatus: 'not_downloaded',
    downloadProgress: 0,
    chapters: [],
    bookmarks: [],
    addedAt: SUBSCRIBED_AT,
    ...overrides,
  };
}

let keySeed = 0;
function item(overrides: Partial<ArchivedEpisodeItem> = {}): ArchivedEpisodeItem {
  keySeed += 1;
  return {
    episodeKey: keySeed.toString(16).padStart(64, '0'),
    podcastTitle: 'Hard Fork',
    episodeTitle: 'An episode',
    bytes: 1_000,
    archivedAtMs: NOW - keySeed * 1_000,
    monthlyCostMicros: 1,
    isShared: false,
    status: 'active',
    ...overrides,
  };
}

const hardFork = podcast('hf', 'Hard Fork');
const cafe = podcast('cafe', 'Café Society');

describe('Archive: shows grouped from archived episodes', () => {
  it('folds case, accents and spacing for matching', () => {
    assert.equal(foldForSearch('  Café   SOCIÉTÉ '), 'cafe societe');
    assert.equal(foldForSearch(undefined), '');
  });

  it('puts an episode under its library show by feed, then by a unique title', () => {
    const byFeed = item({ feedUrl: 'http://feeds.example.com/hf.xml/?utm=1', podcastTitle: 'Old name' });
    const byTitle = item({ podcastTitle: 'hard  fork' });
    const [show] = groupArchiveShows([byFeed, byTitle], [hardFork]);
    assert.equal(show.key, 'show:hf');
    assert.equal(show.podcastId, 'hf');
    assert.equal(show.title, 'Hard Fork');
    assert.equal(show.artworkUrl, hardFork.artworkUrl);
    assert.equal(show.episodes.length, 2);
  });

  it('uses hidden show artwork without treating it as subscribed', () => {
    const [show] = groupArchiveShows([item({ feedUrl: hardFork.feedUrl })], [{ ...hardFork, notSubscribed: true }]);
    assert.equal(show.podcastId, undefined);
    assert.equal(show.artworkUrl, hardFork.artworkUrl);
  });

  it('never guesses between two library shows with the same title', () => {
    const twin = podcast('hf2', 'Hard Fork');
    const [show] = groupArchiveShows([item()], [hardFork, twin]);
    assert.equal(show.podcastId, undefined);
    assert.equal(show.key, 'title:hard fork');
  });

  it('keys shows outside the library by feed, else title, and lists unknown shows last', () => {
    const shows = groupArchiveShows(
      [
        item({ podcastTitle: undefined }),
        item({ podcastTitle: 'Zebra Talk', feedUrl: 'https://z.example.com/feed' }),
        item({ podcastTitle: 'apple hour' }),
      ],
      []
    );
    assert.deepEqual(
      shows.map((s) => [s.key, s.title]),
      [
        ['title:apple hour', 'apple hour'],
        ['feed:z.example.com/feed', 'Zebra Talk'],
        ['unknown', UNKNOWN_SHOW_TITLE],
      ]
    );
  });

  it('keeps shows whose titles differ only by punctuation apart', () => {
    const cpp = podcast('cpp', 'C++ Weekly');
    const shows = groupArchiveShows(
      [item({ podcastTitle: 'C++ Weekly' }), item({ podcastTitle: 'C# Weekly' })],
      [cpp]
    );
    assert.deepEqual(shows.map((s) => [s.title, s.podcastId]), [
      ['C# Weekly', undefined],
      ['C++ Weekly', 'cpp'],
    ]);
  });

  it('sorts episodes newest first and totals bytes', () => {
    const older = item({ archivedAtMs: NOW - DAY_MS, bytes: 300 });
    const newer = item({ archivedAtMs: NOW, bytes: 700 });
    const [show] = groupArchiveShows([older, newer], [hardFork]);
    assert.deepEqual(show.episodes, [newer, older]);
    assert.equal(show.totalBytes, 1_000);
    assert.equal(show.newestArchivedAtMs, NOW);
    assert.deepEqual(recentlyArchived([older, newer], 1), [newer]);
  });

  it('keeps device-only details when the server list refreshes', () => {
    const local = item({ feedUrl: 'https://f.example.com/x', artworkUrl: 'a.jpg', publishedAtMs: 5, durationSec: 60 });
    const fresh = { ...local, feedUrl: undefined, artworkUrl: undefined, publishedAtMs: undefined, durationSec: undefined, bytes: 9 };
    const [merged] = keepLocalArchiveDetails([fresh], [local]);
    assert.equal(merged.feedUrl, 'https://f.example.com/x');
    assert.equal(merged.artworkUrl, 'a.jpg');
    assert.equal(merged.publishedAtMs, 5);
    assert.equal(merged.durationSec, 60);
    assert.equal(merged.bytes, 9);
  });

  it('reads a publish date and duration when the server sends them', () => {
    const normalized = normalizeArchivedEpisodeItem({
      episodeKey: 'a'.repeat(64),
      sizeBytes: 10,
      archivedAt: NOW,
      publishedAt: '2024-01-02T00:00:00Z',
      durationSec: 61.4,
    });
    assert.equal(normalized?.publishedAtMs, Date.parse('2024-01-02T00:00:00Z'));
    assert.equal(normalized?.durationSec, 61);
    const bare = normalizeArchivedEpisodeItem({ episodeKey: 'b'.repeat(64), sizeBytes: 1, archivedAt: NOW });
    assert.equal('publishedAtMs' in (bare ?? {}), false);
  });

  it('reads publishedAtMs as milliseconds, even for a date before 2001', () => {
    const jan2000 = Date.UTC(2000, 0, 1);
    const normalized = normalizeArchivedEpisodeItem({
      episodeKey: 'c'.repeat(64),
      sizeBytes: 1,
      archivedAt: NOW,
      publishedAtMs: jan2000,
    });
    assert.equal(normalized?.publishedAtMs, jan2000);
  });
});

describe('Archive: offline search', () => {
  const shows = groupArchiveShows(
    [
      item({ podcastTitle: 'Café Society', episodeTitle: 'Espresso basics' }),
      item({ podcastTitle: 'Café Society', episodeTitle: 'Tea time' }),
      item({ podcastTitle: 'Hard Fork', episodeTitle: 'Episode 72: Café robots' }),
      item({ podcastTitle: 'Hard Fork', episodeTitle: 'Episode 73' }),
    ],
    [hardFork, cafe]
  );

  it('matches everything for an empty query', () => {
    const matches = searchArchive(shows, '   ');
    assert.equal(matches.length, 2);
    assert.equal(matches[0].episodes.length, 2);
  });

  it('keeps every episode of a show whose title matches, ignoring case and accents', () => {
    const matches = searchArchive(shows, 'CAFE SOC');
    assert.deepEqual(matches.map((m) => [m.show.title, m.episodes.length]), [['Café Society', 2]]);
  });

  it('keeps only matching episodes when only episode titles match', () => {
    const matches = searchArchive(shows, 'café');
    const hf = matches.find((m) => m.show.podcastId === 'hf')!;
    assert.deepEqual(hf.episodes.map((e) => e.episodeTitle), ['Episode 72: Café robots']);
  });

  it('folds quotes and punctuation like every other search box', () => {
    const quoted = groupArchiveShows([item({ podcastTitle: 'Hard Fork', episodeTitle: 'Don’t Panic — Live!' })], []);
    assert.equal(searchArchive(quoted, "don't panic live").length, 1);
    assert.equal(searchArchive(quoted, 'dont').length, 1);
  });

  it('lets words match across the show and episode titles', () => {
    const matches = searchArchive(shows, 'fork 73');
    assert.deepEqual(matches.map((m) => m.episodes.map((e) => e.episodeTitle)), [['Episode 73']]);
    assert.deepEqual(searchArchive(shows, 'nothing here'), []);
  });
});

describe('Archive: open and closed shows', () => {
  it('opens a small archive and closes a large one', () => {
    assert.equal(initialShowExpansion(EXPAND_ALL_MAX_EPISODES).expandedByDefault, true);
    assert.equal(initialShowExpansion(EXPAND_ALL_MAX_EPISODES + 1).expandedByDefault, false);
  });

  it('toggles one show, and Collapse All forgets single choices', () => {
    let state = allShows(false);
    state = toggleShow(state, 'a');
    assert.equal(isShowExpanded(state, 'a'), true);
    assert.equal(isShowExpanded(state, 'b'), false);
    assert.equal(anyShowExpanded(state, ['a', 'b']), true);
    assert.equal(isShowExpanded(toggleShow(state, 'a'), 'a'), false);
    assert.equal(anyShowExpanded(allShows(false), ['a', 'b']), false);
    assert.equal(expandShow(state, 'a'), state);
    assert.equal(isShowExpanded(expandShow(allShows(false), 'b'), 'b'), true);
  });
});

describe('Archive: deleting asks twice and runs one at a time', () => {
  it('names what goes first, then says it cannot be undone', () => {
    const [first, second] = archiveDeletePrompts({ kind: 'episode', title: 'Ep 1' });
    assert.equal(first.title, 'Delete “Ep 1” from your Archive?');
    assert.equal(first.confirmLabel, 'Delete');
    assert.equal(second.message, "This can't be undone. The archived copy is deleted from the server.");
    assert.equal(second.confirmLabel, 'Delete Permanently');
    assert.equal(second.destructive, true);
    const [showFirst, showSecond] = archiveDeletePrompts({ kind: 'show', showTitle: 'HF', episodeCount: 3 });
    assert.match(showFirst.message, /^3 archived episodes will be deleted/);
    assert.match(showSecond.message, /archived copies are deleted/);
    const [allFirst] = archiveDeletePrompts({ kind: 'all', episodeCount: 1, showCount: 1 });
    assert.equal(allFirst.title, 'Delete your entire Archive?');
    assert.match(allFirst.message, /^1 archived episode from 1 show will be deleted/);
  });

  it('never runs two deletes at once, reports progress and collects failures', async () => {
    let running = 0;
    const order: number[] = [];
    const progress: string[] = [];
    const result = await runSequentially(
      [1, 2, 3],
      async (n) => {
        running += 1;
        assert.equal(running, 1);
        await new Promise((r) => setTimeout(r, 1));
        order.push(n);
        running -= 1;
        if (n === 2) throw new Error('offline');
      },
      { onProgress: (done, total) => progress.push(`${done}/${total}`) }
    );
    assert.deepEqual(order, [1, 2, 3]);
    assert.deepEqual(result, { succeeded: [1, 3], failed: [2], stopped: false });
    assert.deepEqual(progress, ['1/3', '2/3', '3/3']);
  });

  it('waits out the rate limit and retries, but gives up on other errors', async () => {
    const waits: number[] = [];
    let calls = 0;
    const result = await runSequentially(
      ['a'],
      async () => {
        calls += 1;
        if (calls < 3) throw new NotesApiError('RATE_LIMITED', 'slow down', { retryAfterSec: 2 });
      },
      { retryDelayMs: archiveDeleteRetryDelayMs, wait: async (ms) => void waits.push(ms) }
    );
    assert.deepEqual(result.succeeded, ['a']);
    assert.deepEqual(waits, [2_000, 2_000]);
    assert.equal(archiveDeleteRetryDelayMs(new Error('x'), 0), null);
    assert.equal(archiveDeleteRetryDelayMs(new NotesApiError('RATE_LIMITED', 'x'), 5), null);
    assert.equal(bulkDeleteFailureNotice(0, 4), null);
    assert.match(bulkDeleteFailureNotice(1, 4)!.message, /^Deleted 3 of 4 episodes\. 1 episode couldn't/);
  });

  it('stops before the next item once told to (the wallet changed)', async () => {
    const done: number[] = [];
    const result = await runSequentially([1, 2, 3], async (n) => void done.push(n), {
      shouldStop: () => done.length === 1,
    });
    assert.deepEqual(done, [1]);
    assert.deepEqual(result, { succeeded: [1], failed: [], stopped: true });
  });
});

describe('Archive: download back as an unplayed episode', () => {
  it('plans update, insert, add-back or Imported Media', () => {
    assert.deepEqual(planArchiveRestore({ libraryEpisodeId: 'e', libraryPodcastId: 'p' }), { kind: 'update', episodeId: 'e' });
    assert.deepEqual(planArchiveRestore({ libraryPodcastId: 'p' }), { kind: 'insert', podcastId: 'p' });
    assert.deepEqual(planArchiveRestore({ feedUrl: ' https://f.example.com/x ' }), {
      kind: 'resubscribe',
      feedUrl: 'https://f.example.com/x',
    });
    assert.deepEqual(planArchiveRestore({ feedUrl: 'pine://imported-media' }), { kind: 'imported' });
    assert.deepEqual(planArchiveRestore({}), { kind: 'imported' });
  });

  const file = { localFileUri: 'file:///media/restored.m4a', fileSizeBytes: 5_000 };
  const published = SUBSCRIBED_AT - 200 * DAY_MS;

  it('inserts with the original publish date, unplayed, from the start, downloaded', () => {
    const archived = item({ publishedAtMs: published, durationSec: 90, episodeTitle: 'Gone from feed' });
    const restored = buildRestoredEpisode({ item: archived, podcastId: 'hf', file, description: RESTORED_IN_SHOW_DESCRIPTION, nowMs: NOW });
    assert.equal(restored.pubDate, published);
    assert.equal(restored.isPlayed, false);
    assert.equal(restored.positionMs, 0);
    assert.equal(restored.durationMs, 90_000);
    assert.equal(restored.downloadStatus, 'downloaded');
    assert.equal(restored.localFileUri, file.localFileUri);
    assert.equal(restored.mimeType, 'audio/mp4');
    assert.equal(libraryEpisodeKey(restored, hardFork), archived.episodeKey);
    assert.equal(findLibraryEpisodeForArchive(archived, [hardFork], [restored], [archived]), restored);
    const noDate = buildRestoredEpisode({ item: item(), podcastId: 'hf', file, description: '', nowMs: NOW });
    assert.notEqual(noDate.pubDate, NOW);
    assert.equal(restoredMimeType('file:///a.mp3?x=1'), 'audio/mpeg');
    assert.equal(importedRestoreDescription('Hard Fork'), 'From Hard Fork. Downloaded from your Archive.');
  });

  it('counts as unplayed under Newest only, in counts and the Unplayed playlist', () => {
    const newest = episode('newest', 'hf', SUBSCRIBED_AT - DAY_MS);
    const oldInFeed = episode('old', 'hf', published);
    const before = buildBacklogIndex([hardFork], [newest, oldInFeed]);
    assert.equal(isBacklogEpisode(oldInFeed, before), true);

    const updated = { ...withRestoredDownload(oldInFeed, file, NOW), isPlayed: false, positionMs: 0 };
    const inserted = buildRestoredEpisode({ item: item({ publishedAtMs: published }), podcastId: 'hf', file, description: '', nowMs: NOW });
    const library = [newest, updated, inserted];
    const index = buildBacklogIndex([hardFork], library);
    assert.equal(countsAsUnplayed(updated, index), true);
    assert.equal(countsAsUnplayed(inserted, index), true);
    const unplayed = createBuiltInPlaylists().find((pl) => pl.id === 'pl_unplayed')!;
    const ids = evaluatePlaylist(unplayed, library, { hf: hardFork }, NOW).map((ep) => ep.id);
    assert.deepEqual(ids.slice().sort(), [inserted.id, 'newest', 'old'].sort());
  });

  it('retries a transfer once with a fresh link, only when the link may have expired', () => {
    assert.equal(shouldRetryWithFreshLink(0, ARCHIVE_LINK_MIN_AGE_MS), true);
    assert.equal(shouldRetryWithFreshLink(0, ARCHIVE_LINK_MIN_AGE_MS - 1), false);
    assert.equal(shouldRetryWithFreshLink(1, ARCHIVE_LINK_MIN_AGE_MS * 10), false);
  });

  it('finds the library episode after its feed moved from http to https', () => {
    const libraryEpisode = episode('moved', 'hf', NOW);
    const oldFeed = hardFork.feedUrl.replace('https://', 'http://');
    const archived = item({ episodeKey: libraryEpisodeKey(libraryEpisode, { feedUrl: oldFeed }), feedUrl: oldFeed });
    assert.equal(findLibraryEpisodeForArchive(archived, [hardFork], [libraryEpisode], [archived]), libraryEpisode);
    const otherShow = podcast('other', 'Other', { feedUrl: 'https://feeds.example.com/other.xml' });
    const stranger = episode('moved', 'other', NOW);
    assert.equal(findLibraryEpisodeForArchive(archived, [otherShow], [stranger], [archived]), undefined);
  });

  it('hashes an episode again when its guid, media or feed changes', () => {
    const original = episode('cache', 'hf', NOW);
    const first = libraryEpisodeKey(original, hardFork);
    assert.equal(libraryEpisodeKey({ ...original }, hardFork), first);
    assert.notEqual(libraryEpisodeKey({ ...original, guid: 'new-guid' }, hardFork), first);
    assert.notEqual(libraryEpisodeKey(original, { feedUrl: 'https://other.example.com/feed' }), first);
    assert.equal(libraryEpisodeKey(original, hardFork), first);
  });

  it('indexes only the listed shows, plus restored episodes anywhere', () => {
    const inShow = episode('in', 'hf', NOW);
    const elsewhere = episode('out', 'other', NOW);
    const otherShow = podcast('other', 'Other');
    const inShowCopy = item({ episodeKey: libraryEpisodeKey(inShow, hardFork) });
    const elsewhereCopy = item({ episodeKey: libraryEpisodeKey(elsewhere, otherShow) });
    const archived = item();
    const restoredImport = {
      ...buildRestoredEpisode({ item: archived, podcastId: 'imported', file, description: '', nowMs: NOW }),
    };
    const index = indexLibraryEpisodesByArchiveKey(
      [hardFork, otherShow],
      [inShow, elsewhere, restoredImport],
      new Set(['hf']),
      [inShowCopy, elsewhereCopy, archived]
    );
    assert.equal(index.get(inShowCopy.episodeKey), inShow);
    assert.equal(index.get(archived.episodeKey), restoredImport);
    assert.equal(index.size, 2);
  });
});

describe('Archive: every podcast is included unless turned off', () => {
  it('starts with no podcast excluded, so new subscriptions are archived too', () => {
    assert.deepEqual(DEFAULT_ARCHIVE_PREFERENCES.excludedFeedUrls, []);
    assert.deepEqual(normalizeArchivePreferences(undefined).excludedFeedUrls, []);
    assert.equal(isPodcastExcludedFromNotes(hardFork.feedUrl, DEFAULT_ARCHIVE_PREFERENCES.excludedFeedUrls), false);
  });

  it('Select None excludes only the shows listed at the time', () => {
    const excluded = normalizeExcludedFeedUrls([hardFork.feedUrl, cafe.feedUrl, `${hardFork.feedUrl}/`]);
    assert.equal(excluded.length, 2);
    assert.equal(isPodcastExcludedFromNotes(cafe.feedUrl, excluded), true);
    assert.equal(isPodcastExcludedFromNotes('https://feeds.example.com/new.xml', excluded), false);
  });
});

describe('Archive: details the server lists with each copy', () => {
  const HOUR_MS = 3_600_000;
  const PUBLISHED = Date.UTC(2019, 4, 6);
  const listed = (overrides: Record<string, unknown>) =>
    normalizeArchivedEpisodeItem({ episodeKey: 'd'.repeat(64), sizeBytes: 1, archivedAt: NOW, ...overrides });

  it('reads feed, guid, publish date, duration and artwork', () => {
    const parsed = listed({
      feedUrl: 'https://feeds.example.com/hf.xml',
      guid: ' guid-1 ',
      publishedAtMs: PUBLISHED,
      durationMs: 90 * 60_000,
      artworkUrl: 'https://img.example.com/a.jpg',
    });
    assert.equal(parsed?.feedUrl, 'https://feeds.example.com/hf.xml');
    assert.equal(parsed?.guid, 'guid-1');
    assert.equal(parsed?.publishedAtMs, PUBLISHED);
    assert.equal(parsed?.durationSec, 90 * 60);
    assert.equal(parsed?.artworkUrl, 'https://img.example.com/a.jpg');
  });

  it('drops each invalid detail and keeps the copy', () => {
    const parsed = listed({
      feedUrl: 'ftp://feeds.example.com/hf.xml',
      guid: 'g'.repeat(513),
      publishedAtMs: Date.UTC(1985, 0, 1),
      durationMs: 49 * HOUR_MS,
      artworkUrl: 'file:///var/art.jpg',
    });
    assert.equal(parsed?.episodeKey, 'd'.repeat(64));
    for (const field of ['feedUrl', 'guid', 'publishedAtMs', 'durationSec', 'artworkUrl']) {
      assert.equal(field in (parsed ?? {}), false, field);
    }
    assert.equal(listed({ publishedAtMs: Date.now() + 3 * DAY_MS })?.publishedAtMs, undefined);
    const scheduled = Date.now() + DAY_MS;
    assert.equal(listed({ publishedAtMs: scheduled })?.publishedAtMs, scheduled);
    assert.equal(listed({ durationMs: -5 })?.durationSec, undefined);
    assert.equal(listed({ artworkUrl: `https://img.example.com/${'a'.repeat(2100)}` })?.artworkUrl, undefined);
  });

  it('still reads what this device saved before: seconds, and its own http artwork', () => {
    const saved = listed({ durationSec: 61.4, artworkUrl: 'http://img.example.com/a.jpg' });
    assert.equal(saved?.durationSec, 61);
    assert.equal(saved?.artworkUrl, 'http://img.example.com/a.jpg');
  });

  it('keeps every detail this device recorded through a save and reload', () => {
    const recorded = item({
      feedUrl: 'https://user:pw@feeds.example.com/premium?token=abc',
      guid: 'p-1',
      artworkUrl: 'https://user:pw@img.example.com/p.jpg',
      publishedAtMs: PUBLISHED,
      durationSec: 1_800,
    });
    const reloaded = normalizeArchivedEpisodeItem(JSON.parse(JSON.stringify(recorded)));
    for (const field of ['feedUrl', 'guid', 'artworkUrl', 'publishedAtMs', 'durationSec'] as const) {
      assert.equal(reloaded?.[field], recorded[field], field);
    }
  });

  it('prefers listed details, then this device, then the archive date', () => {
    const local = item({ feedUrl: 'https://f.example.com/x', guid: 'g-1', publishedAtMs: PUBLISHED - DAY_MS });
    const fromServer = { ...local, guid: undefined, feedUrl: undefined, publishedAtMs: PUBLISHED, durationSec: 60 };
    const [merged] = keepLocalArchiveDetails([fromServer], [local]);
    assert.equal(merged.publishedAtMs, PUBLISHED);
    assert.equal(merged.guid, 'g-1');
    assert.equal(merged.feedUrl, 'https://f.example.com/x');
    const [deviceOnly] = keepLocalArchiveDetails([{ ...fromServer, publishedAtMs: undefined }], [local]);
    assert.equal(restoredPublishDate(deviceOnly), PUBLISHED - DAY_MS);
    const unknown = item({ archivedAtMs: NOW - DAY_MS });
    assert.equal(restoredPublishDate(unknown), NOW - DAY_MS);

    const restored = buildRestoredEpisode({
      item: merged,
      podcastId: 'hf',
      file: { localFileUri: 'file:///a.mp3', fileSizeBytes: 1 },
      description: '',
      nowMs: NOW,
    });
    assert.equal(restored.pubDate, PUBLISHED);
    assert.equal(restored.durationMs, 60_000);
  });
});

describe('Archive: shows stay together across devices and feed moves', () => {
  it('puts copies listed without a feed under the one show outside the library with that title', () => {
    const shows = groupArchiveShows(
      [
        item({ podcastTitle: 'Zebra Talk', feedUrl: 'https://z.example.com/feed' }),
        item({ podcastTitle: 'zebra  talk' }),
      ],
      []
    );
    assert.deepEqual(shows.map((s) => [s.key, s.episodes.length]), [['feed:z.example.com/feed', 2]]);
  });

  it('keeps title-only copies apart when two feeds share the title', () => {
    const shows = groupArchiveShows(
      [
        item({ podcastTitle: 'Daily', feedUrl: 'https://a.example.com/feed' }),
        item({ podcastTitle: 'Daily', feedUrl: 'https://b.example.com/feed' }),
        item({ podcastTitle: 'Daily' }),
      ],
      []
    );
    assert.equal(shows.length, 3);
  });

  it('keeps a copy without a feed apart when two library shows share its title', () => {
    const daily = (id: string) => podcast(id, 'Daily', { feedUrl: `https://${id}.example.com/daily.xml` });
    const thirdDaily = item({ podcastTitle: 'Daily', feedUrl: 'https://third.example.com/daily.xml' });
    const feedless = item({ episodeKey: 'f'.repeat(64), podcastTitle: 'Daily', feedUrl: undefined });
    const shows = groupArchiveShows([thirdDaily, feedless], [daily('a'), daily('b')]);
    assert.deepEqual(shows.map((s) => s.key).sort(), ['feed:third.example.com/daily.xml', 'title:daily']);
  });

  it('keeps a copy whose feed is not in the library apart from a library show with its title', () => {
    const otherDaily = item({ podcastTitle: 'Hard Fork', feedUrl: 'https://other-host.example.com/hf.xml' });
    const inLibrary = item({ podcastTitle: 'Hard Fork', feedUrl: hardFork.feedUrl });
    const shows = groupArchiveShows([otherDaily, inLibrary], [hardFork]);
    assert.deepEqual(shows.map((s) => [s.key, s.podcastId]).sort(), [
      ['feed:other-host.example.com/hf.xml', undefined],
      ['show:hf', 'hf'],
    ]);
  });
});

describe('Archive: a copy is found after its show feed moved', () => {
  const oldFeed = hardFork.feedUrl.replace('https://', 'http://');
  const libraryEp = episode('moved', 'hf', NOW);
  const alone = archiveLibrary([hardFork]);
  const copyFrom = (feedUrl: string, overrides: Partial<ArchivedEpisodeItem> = {}) =>
    item({
      episodeKey: libraryEpisodeKey(libraryEp, { feedUrl }),
      feedUrl,
      guid: libraryEp.guid,
      podcastTitle: 'Hard Fork',
      ...overrides,
    });

  it('matches by feed and guid after a move from http to https, without guessing', () => {
    const copy = copyFrom(oldFeed);
    assert.equal(findArchivedCopy(libraryEp, hardFork, [copy], alone), copy);
    assert.equal(findArchivedCopy({ ...libraryEp, guid: 'other' }, hardFork, [copy], alone), undefined);
    assert.equal(findArchivedCopy(libraryEp, hardFork, [], alone), undefined);
  });

  it('re-hashes with the old address when the copy has no guid', () => {
    const copy = copyFrom(oldFeed, { guid: undefined });
    assert.equal(findArchivedCopy(libraryEp, hardFork, [copy], alone), copy);
  });

  it('matches by show title and guid after a move to a new address, never when two copies claim it', () => {
    const copy = copyFrom('https://old-host.example.com/hf.xml');
    assert.equal(findArchivedCopy(libraryEp, hardFork, [copy], alone), copy);
    const renamed = { ...hardFork, title: 'Other Show' };
    assert.equal(findArchivedCopy(libraryEp, renamed, [copy], archiveLibrary([renamed])), undefined);
    const twin = copyFrom('https://third.example.com/hf.xml');
    assert.equal(findArchivedCopy(libraryEp, hardFork, [copy, twin], alone), undefined);
    const sameEpisodeOverHttp = copyFrom('http://old-host.example.com/hf.xml');
    assert.equal(findArchivedCopy(libraryEp, hardFork, [copy, sameEpisodeOverHttp], alone), copy);
    const feedless = (key: string) => item({ episodeKey: key, guid: libraryEp.guid, feedUrl: undefined });
    assert.equal(findArchivedCopy(libraryEp, hardFork, [feedless('a'.repeat(64)), feedless('b'.repeat(64))], alone), undefined);
    assert.equal(findLibraryEpisodeForArchive(copy, [hardFork], [libraryEp], [copy]), libraryEp);
    assert.equal(findLibraryEpisodeForArchive(copy, [hardFork], [libraryEp], [copy, twin]), undefined);
  });

  it('prefers a feed match over a title match, and never picks between two title matches', () => {
    const copy = copyFrom(hardFork.feedUrl);
    const twinShow = podcast('hf-mirror', 'Hard Fork', { feedUrl: 'https://mirror.example.com/hf.xml' });
    const mirrored = episode('mirrored', 'hf-mirror', NOW, { guid: libraryEp.guid });
    const shows = [twinShow, hardFork];
    assert.equal(findLibraryEpisodeForArchive(copy, shows, [mirrored, libraryEp], [copy]), libraryEp);
    const moved = copyFrom('https://old-host.example.com/hf.xml');
    const thirdShow = podcast('hf-third', 'Hard Fork', { feedUrl: 'https://third.example.com/hf.xml' });
    const third = episode('third', 'hf-third', NOW, { guid: libraryEp.guid });
    assert.equal(findLibraryEpisodeForArchive(moved, [twinShow, thirdShow], [mirrored, third], [moved]), undefined);
  });

  it('shows the Downloaded mark and recovers playback from a moved copy', () => {
    const copy = copyFrom(oldFeed);
    const index = indexLibraryEpisodesByArchiveKey([hardFork], [libraryEp], new Set(['hf']), [copy]);
    assert.equal(index.get(copy.episodeKey), libraryEp);

    const failed = {
      episode: libraryEp,
      podcast: hardFork,
      podcasts: [hardFork],
      triedThisGeneration: false,
      playingArchivedCopy: false,
      linkAgeMs: 0,
    };
    assert.equal(archiveRecoveryKey({ ...failed, archivedEpisodes: [copy] }), copy.episodeKey);
    assert.equal(archiveRecoveryKey({ ...failed, archivedEpisodes: [item()] }), null);
    assert.equal(archiveRecoveryKey({ ...failed, archivedEpisodes: [] }), libraryEpisodeKey(libraryEp, hardFork));
    assert.equal(archiveKeyForEpisode(libraryEp, hardFork, [copy], [hardFork]), copy.episodeKey);
    assert.equal(archiveKeyForEpisode(libraryEp, hardFork, [], [hardFork]), libraryEpisodeKey(libraryEp, hardFork));
  });

  it("never ties a copy by title when two library shows share it, so one show cannot play the other's audio", () => {
    const twinShow = podcast('hf-twin', 'Hard Fork', { feedUrl: 'https://twin.example.com/hf.xml' });
    const twinEp = episode('twin', 'hf-twin', NOW, { guid: libraryEp.guid });
    const copy = copyFrom(hardFork.feedUrl);
    const library = [hardFork, twinShow];
    assert.equal(archiveLibrary(library).uniqueTitles.has('hard fork'), false);
    assert.equal(archiveKeyForEpisode(twinEp, twinShow, [copy], library), libraryEpisodeKey(twinEp, twinShow));
    assert.equal(archiveKeyForEpisode(libraryEp, hardFork, [copy], library), copy.episodeKey);
    const failed = { triedThisGeneration: false, playingArchivedCopy: false, linkAgeMs: 0 };
    assert.equal(archiveRecoveryKey({ ...failed, episode: twinEp, podcast: twinShow, podcasts: library, archivedEpisodes: [copy] }), null);
    const moved = copyFrom('https://old-host.example.com/hf.xml');
    assert.equal(findLibraryEpisodeForArchive(moved, library, [twinEp], [moved]), undefined);
  });

  it("never gives a renamed show's copy to another show that now has its old title", () => {
    const renamed = { ...hardFork, title: 'Hard Fork Tech' };
    const twinShow = podcast('hf-twin', 'Hard Fork', { feedUrl: 'https://twin.example.com/hf.xml' });
    const twinEp = episode('twin', 'hf-twin', NOW, { guid: libraryEp.guid });
    const copy = copyFrom(hardFork.feedUrl);
    const library = [renamed, twinShow];
    assert.equal(archiveKeyForEpisode(twinEp, twinShow, [copy], library), libraryEpisodeKey(twinEp, twinShow));
    assert.equal(findLibraryEpisodeForArchive(copy, library, [twinEp], [copy]), undefined);
    assert.equal(findLibraryEpisodeForArchive(copy, library, [twinEp, libraryEp], [copy]), libraryEp);
  });

  it('finds and marks the library episode of an http copy when an https copy of it is archived too', () => {
    const httpCopy = copyFrom(oldFeed);
    const httpsCopy = copyFrom(hardFork.feedUrl);
    const archived = [httpsCopy, httpCopy];
    assert.equal(findLibraryEpisodeForArchive(httpCopy, [hardFork], [libraryEp], archived), libraryEp);
    assert.equal(findLibraryEpisodeForArchive(httpsCopy, [hardFork], [libraryEp], archived), libraryEp);
    const index = indexLibraryEpisodesByArchiveKey([hardFork], [libraryEp], new Set(['hf']), archived);
    assert.equal(index.get(httpCopy.episodeKey), libraryEp);
    assert.equal(index.get(httpsCopy.episodeKey), libraryEp);

    const legacyHttp = copyFrom(oldFeed, { guid: undefined });
    const withLegacy = indexLibraryEpisodesByArchiveKey([hardFork], [libraryEp], new Set(['hf']), [httpsCopy, legacyHttp]);
    assert.equal(withLegacy.get(legacyHttp.episodeKey), libraryEp);
    assert.equal(withLegacy.get(httpsCopy.episodeKey), libraryEp);
  });

  it('plays and marks the episode downloaded back from the http copy when the https copy is chosen', () => {
    const httpCopy = copyFrom(oldFeed);
    const httpsCopy = copyFrom(hardFork.feedUrl);
    const archived = [httpsCopy, httpCopy];
    const restored = episode('restored', 'hf', NOW, { guid: restoredEpisodeGuid(httpCopy.episodeKey) });
    assert.equal(findLibraryEpisodeForArchive(httpsCopy, [hardFork], [restored], archived), restored);
    const index = indexLibraryEpisodesByArchiveKey([hardFork], [restored], new Set(['hf']), archived);
    assert.equal(index.get(httpsCopy.episodeKey), restored);

    const restoredHttps = episode('restored-https', 'hf', NOW, { guid: restoredEpisodeGuid(httpsCopy.episodeKey) });
    assert.equal(findLibraryEpisodeForArchive(httpsCopy, [hardFork], [restored, restoredHttps], archived), restoredHttps);
  });

  it('ties an episode downloaded back from a copy to its legacy twin without a guid', () => {
    const httpsCopy = copyFrom(hardFork.feedUrl);
    const legacyHttp = copyFrom(oldFeed, { guid: undefined });
    const archived = [httpsCopy, legacyHttp];
    const restored = episode('restored', 'hf', NOW, { guid: restoredEpisodeGuid(httpsCopy.episodeKey) });
    assert.equal(findLibraryEpisodeForArchive(legacyHttp, [hardFork], [restored], archived), restored);
    const index = indexLibraryEpisodesByArchiveKey([hardFork], [restored], new Set(['hf']), archived);
    assert.equal(index.get(legacyHttp.episodeKey), restored);
    assert.equal(index.get(httpsCopy.episodeKey), restored);
  });

  it('ties an episode downloaded back from a copy to its twin at the current address, either way round', () => {
    const httpCopy = copyFrom(oldFeed);
    const legacyHttps = copyFrom(hardFork.feedUrl, { guid: undefined });
    const fromHttp = episode('from-http', 'hf', NOW, { guid: restoredEpisodeGuid(httpCopy.episodeKey) });
    const index = indexLibraryEpisodesByArchiveKey([hardFork], [fromHttp], new Set(['hf']), [httpCopy, legacyHttps]);
    assert.equal(index.get(legacyHttps.episodeKey), fromHttp);

    const httpsCopy = copyFrom(hardFork.feedUrl);
    const legacyHttp = copyFrom(oldFeed, { guid: undefined });
    const fromLegacy = episode('from-legacy', 'hf', NOW, { guid: restoredEpisodeGuid(legacyHttp.episodeKey) });
    const archived = [legacyHttp, httpsCopy];
    const reverse = indexLibraryEpisodesByArchiveKey([hardFork], [fromLegacy], new Set(['hf']), archived);
    assert.equal(reverse.get(httpsCopy.episodeKey), fromLegacy);
    assert.equal(findLibraryEpisodeForArchive(httpsCopy, [hardFork], [fromLegacy], archived), fromLegacy);
  });

  it('keeps the same library object while no show title or feed changes', () => {
    const library = archiveLibrary([hardFork]);
    const edited: Podcast = { ...hardFork, description: 'new' };
    assert.equal(archiveLibrary([edited]), library);
    assert.notEqual(archiveLibrary([hardFork, podcast('other', 'Other Show')]), library);
  });

  it('lists the library shows a copy on screen may belong to, also after a host move', () => {
    const moved = copyFrom('https://old-host.example.com/hf.xml');
    const other = podcast('other', 'Other Show');
    const ids = (items: ArchivedEpisodeItem[]) => libraryShowsForCopies(items, [hardFork, other]).map((p) => p.id);
    assert.deepEqual(ids([moved]), ['hf']);
    assert.deepEqual(ids([copyFrom(oldFeed, { guid: undefined, podcastTitle: 'Renamed' })]), ['hf']);
    assert.deepEqual(ids([copyFrom('https://old-host.example.com/hf.xml', { guid: undefined })]), []);
    assert.deepEqual(ids([item({ feedUrl: undefined, guid: undefined })]), []);
  });
});

describe('Archive: a restored copy after its download is deleted (final review FX3, FX4)', () => {
  const file = { localFileUri: 'file:///media/restored.m4a', fileSizeBytes: 5_000 };
  const restoredFrom = (archived: ArchivedEpisodeItem): Episode =>
    buildRestoredEpisode({ item: archived, podcastId: 'hf', file, description: '', nowMs: NOW });

  it('downloads and streams again from its Archive copy, not the deleted file', () => {
    const archived = item();
    const deleted: Episode = { ...restoredFrom(archived), downloadStatus: 'not_downloaded', localFileUri: undefined };
    assert.equal(restoredCopyArchiveKey(deleted), archived.episodeKey);
    assert.equal(restoredCopyArchiveKey(episode('feed', 'hf', NOW)), null);
  });

  it('finds its note under the archive key, from the episode or from a capture of it', () => {
    const archived = item({ feedUrl: hardFork.feedUrl, guid: 'original-guid' });
    const restored = restoredFrom(archived);
    const capture = { feedUrl: hardFork.feedUrl, episodeGuid: restored.guid, mediaUrl: restored.mediaUrl };
    // The bug: hashing the synthetic guid gives a key no note has.
    assert.notEqual(computeEpisodeKey({ feedUrl: hardFork.feedUrl, guid: restored.guid, mediaUrl: restored.mediaUrl }), archived.episodeKey);
    assert.equal(captureEpisodeKey(capture), archived.episodeKey);
    assert.equal(libraryEpisodeKey(restored, hardFork), archived.episodeKey);

    const fromFeed = episode('feed', 'hf', NOW);
    const feedCapture = { feedUrl: hardFork.feedUrl, episodeGuid: fromFeed.guid, mediaUrl: fromFeed.mediaUrl };
    assert.equal(captureEpisodeKey(feedCapture), libraryEpisodeKey(fromFeed, hardFork));
    assert.equal(captureEpisodeKey(feedCapture), computeEpisodeKey({ feedUrl: hardFork.feedUrl, guid: fromFeed.guid, mediaUrl: fromFeed.mediaUrl }));
  });

  it('asks for no Notes the server cannot make: its feed no longer lists it', () => {
    const restored = restoredFrom(item());
    const capture = { feedUrl: hardFork.feedUrl, episodeGuid: restored.guid, mediaUrl: restored.mediaUrl };
    const rules = { skipPrivateFeeds: false };
    assert.equal(getNotesCaptureBlock(capture, rules), 'archived_copy');
    assert.equal(getNotesCaptureBlock({ ...capture, isImportedMedia: true }, rules), 'archived_copy');
    const fromFeed = episode('feed', 'hf', NOW);
    assert.equal(getNotesCaptureBlock({ feedUrl: hardFork.feedUrl, episodeGuid: fromFeed.guid, mediaUrl: fromFeed.mediaUrl }, rules), null);
  });

  it('a session-only Archive stream finds its note by its archive key and never sends its link', () => {
    const archived = item();
    const stream = buildArchivePlaybackEpisode(archived, 'https://archive.example.com/object.mp3?sig=1', NOW);
    assert.equal(noteKeyForEpisode(stream, undefined), archived.episodeKey);
    const fromFeed = episode('feed', 'hf', NOW);
    assert.equal(noteKeyForEpisode(fromFeed, hardFork), libraryEpisodeKey(fromFeed, hardFork));
    const capture = { podcastId: stream.podcastId, feedUrl: '', episodeGuid: stream.guid, mediaUrl: stream.mediaUrl };
    assert.equal(isArchiveCopyCapture(capture), true);
    assert.equal(getNotesCaptureBlock(capture, { skipPrivateFeeds: false }), 'archived_copy');
    assert.equal(isArchiveCopyCapture({ podcastId: 'hf', episodeGuid: fromFeed.guid }), false);
  });
});

describe('Archive: a private feed never sends its address (archiveStoreIdentity)', () => {
  const libraryEp = episode('private-ep', 'hf', NOW - DAY_MS);
  const capture = {
    feedUrl: hardFork.feedUrl,
    episodeGuid: libraryEp.guid,
    mediaUrl: libraryEp.mediaUrl,
    artworkUrl: 'https://img.example.com/hf.jpg',
  };
  const episodeIdHash = computeEpisodeIdHash(libraryEp.guid);
  // Its source is the show's feed address, as the listener subscribed to it.
  const privateOf = (sourceUrl: string) =>
    computePrivateEpisodeKey({ mediaUrl: libraryEp.mediaUrl, guid: libraryEp.guid, sourceUrl });
  const { episodeKey: privateKey } = privateOf(hardFork.feedUrl);
  const audioKey = computeEpisodeKey({ mediaUrl: libraryEp.mediaUrl });

  it('keeps a public show unchanged: feed, guid and artwork, keyed by feed and guid', () => {
    assert.deepEqual(archiveStoreIdentity(capture), {
      episodeKey: captureEpisodeKey(capture),
      feedUrl: hardFork.feedUrl,
      guid: libraryEp.guid,
      artworkUrl: 'https://img.example.com/hf.jpg',
    });
  });

  it('sends no feed, guid or artwork for a show saved with a login, only their hashes', () => {
    const logins: { username?: string; hasPassword?: boolean }[] = [{ username: 'listener' }, { hasPassword: true }];
    for (const login of logins) {
      // A saved username joins the source; a password, never read, does not.
      const own = privateOf(privateSourceUrl(hardFork.feedUrl, libraryEp.mediaUrl, login.username));
      assert.deepEqual(archiveStoreIdentity({ ...capture, ...login }), { ...own });
      assert.equal(own.episodeKey === privateKey, login.username === undefined);
      const body = buildArchiveStoreInput({ ...capture, ...login, podcastTitle: 'Hard Fork' });
      assert.equal(body.episodeIdHash, episodeIdHash);
      assert.equal(body.sourceHash, own.sourceHash);
      assert.ok(!JSON.stringify(body).includes(libraryEp.guid));
      assert.ok(!JSON.stringify(body).includes('feeds.example.com'));
    }
  });

  it('gives a feed with a token in its URL the same private shape, keyed by that token', () => {
    const tokenFeed = { ...capture, feedUrl: 'https://feeds.example.com/hf.xml?auth=secret_token_xyz' };
    const own = privateOf(tokenFeed.feedUrl);
    assert.deepEqual(archiveStoreIdentity(tokenFeed), { ...own });
    assert.notEqual(own.episodeKey, privateKey);
    assert.ok(!JSON.stringify(buildArchiveStoreInput(tokenFeed)).includes('secret_token_xyz'));
  });

  it('files a private copy under its library episode, by guid hash, or by audio alone with its guid', () => {
    // The server lists no feed or guid for a private feed's copy; the device that archived
    // it lists the guid. An audio-only copy without one is any query's (next describe).
    const other = episode('other-ep', 'hf', NOW - 2 * DAY_MS);
    const copies = [
      item({ episodeKey: privateKey, podcastTitle: 'Hard Fork' }),
      item({ episodeKey: audioKey, guid: libraryEp.guid, podcastTitle: 'Hard Fork' }),
    ];
    for (const copy of copies) {
      assert.equal(findArchivedCopy(libraryEp, hardFork, [copy], archiveLibrary([hardFork])), copy);
      assert.equal(findArchivedCopy(other, hardFork, [copy], archiveLibrary([hardFork])), undefined);
      assert.equal(findLibraryEpisodeForArchive(copy, [hardFork, cafe], [other, libraryEp], [copy]), libraryEp);
      const index = indexLibraryEpisodesByArchiveKey([hardFork], [libraryEp, other], new Set(['hf']), [copy]);
      assert.equal(index.get(copy.episodeKey), libraryEp);
      assert.equal(index.size, 1);
    }
  });

  it('keeps apart private episodes whose audio links differ only in the query', () => {
    const one = episode('q1', 'hf', NOW - DAY_MS, { mediaUrl: 'https://private.example.com/dl.php?episode=1&token=t' });
    const two = episode('q2', 'hf', NOW - 2 * DAY_MS, { mediaUrl: 'https://private.example.com/dl.php?episode=2&token=t' });
    const sourceUrl = hardFork.feedUrl;
    const copy = item({ episodeKey: computePrivateEpisodeKey({ mediaUrl: one.mediaUrl, guid: one.guid, sourceUrl }).episodeKey });
    const library = archiveLibrary([hardFork]);
    assert.equal(findArchivedCopy(one, hardFork, [copy], library), copy);
    assert.equal(findArchivedCopy(two, hardFork, [copy], library), undefined);
  });

  it("files only a copy keyed with the show's own feed address, which a rotated token changes", () => {
    const library = archiveLibrary([hardFork]);
    const copy = item({ episodeKey: privateKey, podcastTitle: 'Hard Fork' });
    const rotated = { ...hardFork, feedUrl: `${hardFork.feedUrl}?token=new` };
    const otherSubscriber = item({ episodeKey: privateOf(rotated.feedUrl).episodeKey });
    // Asked in turn, so a key cached for one address is never given for the other.
    for (let round = 0; round < 2; round += 1) {
      assert.equal(findArchivedCopy(libraryEp, hardFork, [copy], library), copy);
      assert.equal(findArchivedCopy(libraryEp, rotated, [copy], library), undefined);
      assert.equal(findArchivedCopy(libraryEp, rotated, [otherSubscriber], library), otherSubscriber);
      assert.equal(findArchivedCopy(libraryEp, hardFork, [otherSubscriber], library), undefined);
    }
    assert.equal(findArchivedCopyForCapture(capture, [otherSubscriber]), undefined);
    assert.equal(findArchivedCopyForCapture({ ...capture, feedUrl: rotated.feedUrl }, [otherSubscriber]), otherSubscriber);
  });

  it('keys an episode without a show by its full audio link, in the library and at capture alike', () => {
    const loose = episode('loose', 'gone', NOW, { mediaUrl: 'https://private.example.com/dl.php?ep=9&tok=t' });
    const looseCapture = { feedUrl: '', episodeGuid: loose.guid, mediaUrl: loose.mediaUrl };
    const { episodeKey } = archiveStoreIdentity(looseCapture);
    const sourceUrl = loose.mediaUrl;
    assert.equal(episodeKey, computePrivateEpisodeKey({ mediaUrl: loose.mediaUrl, guid: loose.guid, sourceUrl }).episodeKey);
    const copy = item({ episodeKey });
    assert.equal(findArchivedCopy(loose, undefined, [copy], archiveLibrary([])), copy);
    assert.equal(findArchivedCopyForCapture(looseCapture, [copy]), copy);
  });

  it('never files another show\'s copy by its audio address', () => {
    // Cafe lists the same audio file; its copy names its feed, so only a feed match may claim it.
    const cafeCopy = item({ episodeKey: audioKey, feedUrl: cafe.feedUrl, podcastTitle: 'Café Society' });
    const feedless = item({ podcastTitle: 'Somewhere else' });
    const library = archiveLibrary([hardFork, cafe]);
    assert.equal(findArchivedCopy(libraryEp, hardFork, [cafeCopy, feedless], library), undefined);
    const privateCopy = item({ episodeKey: privateKey, feedUrl: cafe.feedUrl });
    assert.equal(findArchivedCopy(libraryEp, hardFork, [privateCopy, feedless], library), undefined);
  });
});

describe('Archive: an episode already archived under any key is not sent again', () => {
  const libraryEp = episode('dup-ep', 'hf', NOW - DAY_MS);
  const capture = { feedUrl: hardFork.feedUrl, episodeGuid: libraryEp.guid, mediaUrl: libraryEp.mediaUrl };
  const feedKey = captureEpisodeKey(capture);
  const privateKey = computePrivateEpisodeKey({
    mediaUrl: libraryEp.mediaUrl,
    guid: libraryEp.guid,
    sourceUrl: hardFork.feedUrl,
  }).episodeKey;
  const audioKey = computeEpisodeKey({ mediaUrl: libraryEp.mediaUrl });

  it('finds the copy by feed key, private key or audio key', () => {
    const copies = [
      item({ episodeKey: feedKey }),
      item({ episodeKey: privateKey }),
      item({ episodeKey: audioKey, guid: libraryEp.guid }),
    ];
    for (const copy of copies) {
      assert.equal(findArchivedCopyForCapture(capture, [item(), copy]), copy, copy.episodeKey);
    }
    // This device lists the feed and guid of a private copy it archived itself.
    const own = item({ episodeKey: privateKey, feedUrl: hardFork.feedUrl, guid: libraryEp.guid });
    assert.equal(findArchivedCopyForCapture(capture, [own]), own);
    assert.equal(findArchivedCopyForCapture(capture, []), undefined);
  });

  it('ignores an audio-key copy that names another feed or another guid', () => {
    const otherShow = item({ episodeKey: audioKey, feedUrl: cafe.feedUrl });
    const otherEpisode = item({ episodeKey: audioKey, feedUrl: hardFork.feedUrl, guid: 'guid-someone-else' });
    for (const copy of [otherShow, otherEpisode]) {
      assert.equal(findArchivedCopyForCapture(capture, [copy]), undefined);
    }
  });

  it('finds a copy archived under the http feed once the feed is https', () => {
    const httpFeed = hardFork.feedUrl.replace('https://', 'http://');
    const httpKey = captureEpisodeKey({ ...capture, feedUrl: httpFeed });
    const httpCopy = item({ episodeKey: httpKey, feedUrl: httpFeed, guid: libraryEp.guid });
    assert.notEqual(httpKey, feedKey);
    assert.equal(findArchivedCopyForCapture(capture, [httpCopy]), httpCopy);
    assert.equal(findArchivedCopy(libraryEp, hardFork, [httpCopy], archiveLibrary([hardFork])), httpCopy);
    assert.equal(findArchivedCopyForCapture({ ...capture, episodeGuid: 'guid-other' }, [httpCopy]), undefined);
    assert.equal(findArchivedCopyForCapture({ ...capture, episodeGuid: ` ${libraryEp.guid}\t` }, [httpCopy]), httpCopy);
  });

  it('finds a copy listed under the http feed without a guid once the feed is https, as the library does', () => {
    const httpFeed = hardFork.feedUrl.replace('https://', 'http://');
    const legacy = item({ episodeKey: captureEpisodeKey({ ...capture, feedUrl: httpFeed }), feedUrl: httpFeed });
    assert.equal(findArchivedCopy(libraryEp, hardFork, [legacy], archiveLibrary([hardFork])), legacy);
    assert.equal(findArchivedCopyForCapture(capture, [legacy]), legacy);
    assert.equal(findArchivedCopyForCapture({ ...capture, episodeGuid: `  ${libraryEp.guid} ` }, [legacy]), legacy);
    assert.equal(findArchivedCopyForCapture({ ...capture, episodeGuid: 'guid-other' }, [legacy]), undefined);
    const otherShow = { ...capture, feedUrl: cafe.feedUrl };
    assert.equal(findArchivedCopyForCapture(otherShow, [legacy]), undefined);
  });
});

describe('Archive: an audio-only key matches only its own episode', () => {
  // A private feed whose episodes differ only in the audio link's query share the v1 audio key.
  const show = podcast('pv', 'Members Only', { feedUrl: 'https://private.example.com/feed.xml?token=t' });
  const one = episode('pv1', 'pv', NOW - DAY_MS, { mediaUrl: 'https://private.example.com/audio.mp3?ep=1&tok=t' });
  const two = episode('pv2', 'pv', NOW - 2 * DAY_MS, { mediaUrl: 'https://private.example.com/audio.mp3?ep=2&tok=t' });
  const audioKey = computeEpisodeKey({ mediaUrl: one.mediaUrl });
  const library = archiveLibrary([show]);
  const captureOf = (ep: Episode) => ({ feedUrl: show.feedUrl, episodeGuid: ep.guid, mediaUrl: ep.mediaUrl });

  it('a legacy copy that lists no guid matches neither episode', () => {
    assert.equal(computeEpisodeKey({ mediaUrl: two.mediaUrl }), audioKey, 'both links share the key');
    const legacy = item({ episodeKey: audioKey, podcastTitle: 'Members Only' });
    for (const ep of [one, two]) {
      assert.equal(findArchivedCopyForCapture(captureOf(ep), [legacy]), undefined, ep.id);
      assert.equal(findArchivedCopy(ep, show, [legacy], library), undefined, ep.id);
    }
    assert.equal(findLibraryEpisodeForArchive(legacy, [show], [one, two], [legacy]), undefined);
  });

  it("a copy that lists the episode's guid matches that episode only", () => {
    const own = item({ episodeKey: audioKey, guid: one.guid, podcastTitle: 'Members Only' });
    assert.equal(findArchivedCopyForCapture(captureOf(one), [own]), own);
    assert.equal(findArchivedCopyForCapture(captureOf(two), [own]), undefined);
    assert.equal(findArchivedCopy(one, show, [own], library), own);
    assert.equal(findArchivedCopy(two, show, [own], library), undefined);
    assert.equal(findLibraryEpisodeForArchive(own, [show], [two, one], [own]), one);
    // A listed guid with spaces around it is still the episode's, at capture as in the library.
    const padded = item({ episodeKey: audioKey, guid: ` ${one.guid}\n`, podcastTitle: 'Members Only' });
    assert.equal(findArchivedCopyForCapture(captureOf(one), [padded]), padded);
    assert.equal(findArchivedCopy(one, show, [padded], library), padded);
    assert.equal(findArchivedCopyForCapture(captureOf(two), [padded]), undefined);
  });

  it('a legacy copy that lists no guid matches an episode whose link has no query', () => {
    const plain = episode('pv3', 'pv', NOW - 3 * DAY_MS, { mediaUrl: 'https://private.example.com/audio-3.mp3' });
    const legacy = item({ episodeKey: computeEpisodeKey({ mediaUrl: plain.mediaUrl }), podcastTitle: 'Members Only' });
    assert.equal(findArchivedCopyForCapture(captureOf(plain), [legacy]), legacy);
    assert.equal(findArchivedCopy(plain, show, [legacy], library), legacy);
    assert.equal(findLibraryEpisodeForArchive(legacy, [show], [one, plain], [legacy]), plain);
    // Listed under another show's feed, it is that show's: never claimed by its audio key.
    const elsewhere = { ...legacy, feedUrl: cafe.feedUrl };
    assert.equal(findArchivedCopyForCapture(captureOf(plain), [elsewhere]), undefined);
    assert.equal(findArchivedCopy(plain, show, [elsewhere], library), undefined);
  });

  it('owns an audio-only copy by its listed guid (spaces ignored), else only for a link with no query', () => {
    const plainUrl = 'https://private.example.com/audio.mp3';
    const queryUrl = 'https://private.example.com/audio.mp3?ep=1';
    const claim = (guid: string | undefined, mediaUrl: string) => ({ guid, mediaUrl });
    assert.equal(ownsAudioOnlyCopy({ guid: ' g1 ' }, claim('g1', queryUrl)), true);
    assert.equal(ownsAudioOnlyCopy({ guid: 'g1' }, claim(' g1\n', queryUrl)), true);
    assert.equal(ownsAudioOnlyCopy({ guid: 'g1' }, claim('g2', plainUrl)), false, 'a listed guid decides');
    assert.equal(ownsAudioOnlyCopy({ guid: 'g1' }, claim(undefined, plainUrl)), false);
    assert.equal(ownsAudioOnlyCopy({}, claim('g1', plainUrl)), true);
    assert.equal(ownsAudioOnlyCopy({ guid: '  ' }, claim('g1', plainUrl)), true, 'a blank guid lists none');
    assert.equal(ownsAudioOnlyCopy({}, claim('g1', queryUrl)), false);
    assert.equal(ownsAudioOnlyCopy({}, claim('g1', `${plainUrl}?`)), false, 'an empty query still shares the key');
    assert.equal(ownsAudioOnlyCopy({}, claim('g1', `${plainUrl}#t=10`)), true, 'a fragment is no query');
  });

  it('never ties a legacy copy without a guid by its title: member feeds repeat titles', () => {
    // "Bonus Episode" twice in one feed: a title would play one episode's audio for the other.
    const bonusOne = { ...one, title: 'Bonus Episode' };
    const bonusTwo = { ...two, title: 'Bonus Episode' };
    const legacy = item({ episodeKey: audioKey, podcastTitle: 'Members Only', episodeTitle: 'Bonus Episode' });
    for (const ep of [bonusOne, bonusTwo]) {
      assert.equal(findArchivedCopy(ep, show, [legacy], library), undefined, ep.id);
      assert.equal(findArchivedCopyForCapture(captureOf(ep), [legacy]), undefined, ep.id);
    }
    assert.equal(findLibraryEpisodeForArchive(legacy, [show], [bonusTwo, bonusOne], [legacy]), undefined);
  });

  it('a capture without a guid matches an audio-only copy only by the same rule', () => {
    const copy = item({ episodeKey: audioKey, episodeTitle: one.title });
    // The link has a query: this may be any episode of the feed, whatever its title.
    assert.equal(findArchivedCopyForCapture({ mediaUrl: one.mediaUrl }, [copy]), undefined);
    assert.equal(findArchivedCopyForCapture({ feedUrl: show.feedUrl, mediaUrl: one.mediaUrl }, [copy]), undefined);
    const plain = 'https://private.example.com/audio-3.mp3';
    const plainCopy = item({ episodeKey: computeEpisodeKey({ mediaUrl: plain }) });
    assert.equal(findArchivedCopyForCapture({ mediaUrl: plain }, [plainCopy]), plainCopy);
  });

  it('holds a private key without a guid to the same rule: it drops the query too', () => {
    // A guidless capture's private key has no `|gid:`, so ?ep=1 and ?ep=2 share it.
    const guidless = (ep: Episode) => ({ feedUrl: show.feedUrl, mediaUrl: ep.mediaUrl });
    const sharedKey = archiveStoreIdentity(guidless(one)).episodeKey;
    assert.equal(archiveStoreIdentity(guidless(two)).episodeKey, sharedKey);
    const copy = item({ episodeKey: sharedKey });
    for (const ep of [one, two]) assert.equal(findArchivedCopyForCapture(guidless(ep), [copy]), undefined, ep.id);
    const plain = { feedUrl: show.feedUrl, mediaUrl: 'https://private.example.com/audio-3.mp3' };
    const plainCopy = item({ episodeKey: archiveStoreIdentity(plain).episodeKey });
    assert.equal(findArchivedCopyForCapture(plain, [plainCopy]), plainCopy, 'its key names the file');
    // With a guid the private key names the episode, so a copy listing none is its own.
    const withGuid = { ...guidless(one), episodeGuid: one.guid };
    const ownCopy = item({ episodeKey: archiveStoreIdentity(withGuid).episodeKey });
    assert.equal(findArchivedCopyForCapture(withGuid, [ownCopy]), ownCopy);
  });

  it('owns a copy under a private key by the guid hashed into it, else by the audio rule', () => {
    const queryUrl = 'https://private.example.com/audio.mp3?ep=1';
    const plainUrl = 'https://private.example.com/audio.mp3';
    const copy = item({ episodeKey: audioKey });
    assert.equal(ownsAudioKeyCopy(copy, { guid: 'g1', mediaUrl: queryUrl }, 'private'), true);
    assert.equal(ownsAudioKeyCopy(copy, { guid: ' ', mediaUrl: queryUrl }, 'private'), false, 'a blank guid is none');
    assert.equal(ownsAudioKeyCopy(copy, { guid: undefined, mediaUrl: queryUrl }, 'private'), false);
    assert.equal(ownsAudioKeyCopy(copy, { guid: undefined, mediaUrl: plainUrl }, 'private'), true);
    const listed = item({ episodeKey: audioKey, guid: 'g2' });
    assert.equal(ownsAudioKeyCopy(listed, { guid: 'g1', mediaUrl: plainUrl }, 'private'), false, 'a listed guid decides');
    assert.equal(ownsAudioKeyCopy(listed, { guid: ' g2 ', mediaUrl: queryUrl }, 'private'), true);
    assert.equal(ownsAudioKeyCopy(copy, { guid: 'g1', mediaUrl: queryUrl }, 'audio'), false, 'the v1 key hashes no guid');
  });
});

describe('Archive: an exact key that is the audio key passes the ownership rule', () => {
  // Without a feed or a guid an episode's own key is the v1 audio key, which drops the query.
  const linkOne = 'https://private.example.com/audio.mp3?ep=1&tok=t';
  const audioKey = computeEpisodeKey({ mediaUrl: linkOne });
  // Another episode's copy, as 1.0.0 archived it: under the shared key, with no guid.
  const otherEpisode = item({ episodeKey: audioKey, episodeTitle: 'Episode one' });

  it("at capture, another episode's copy under the same audio key is not this one", () => {
    const capture = { mediaUrl: linkOne };
    assert.equal(captureEpisodeKey(capture), audioKey, "the capture's own key");
    assert.equal(findArchivedCopyForCapture(capture, [otherEpisode]), undefined);
    const blankFeed = { ...capture, feedUrl: '  ', episodeGuid: 'g1' };
    const blankGuid = { ...capture, feedUrl: hardFork.feedUrl, episodeGuid: '  ' };
    for (const input of [blankFeed, blankGuid]) {
      assert.equal(captureEpisodeKey(input), audioKey);
      assert.equal(findArchivedCopyForCapture(input, [otherEpisode]), undefined);
    }
    const ownCopy = item({ episodeKey: audioKey, guid: 'g1' });
    assert.equal(findArchivedCopyForCapture(blankFeed, [ownCopy]), ownCopy, 'it lists the guid');
    const plainLink = 'https://private.example.com/audio-1.mp3';
    const plainCopy = item({ episodeKey: computeEpisodeKey({ mediaUrl: plainLink }) });
    assert.equal(findArchivedCopyForCapture({ mediaUrl: plainLink }, [plainCopy]), plainCopy, 'its key names the file');
  });

  it('in the library, an episode without a show or feed is matched by the same rule', () => {
    const loose = episode('loose-a', 'gone', NOW, { mediaUrl: linkOne, title: 'Episode one' });
    const ownCopy = item({ episodeKey: audioKey, guid: loose.guid });
    const noFeed = podcast('nf', 'No Feed', { feedUrl: '' });
    const library = archiveLibrary([noFeed]);
    for (const show of [undefined, noFeed]) {
      assert.equal(libraryEpisodeKey(loose, show), audioKey);
      assert.equal(findArchivedCopy(loose, show, [otherEpisode], library), undefined);
      assert.equal(findArchivedCopy(loose, show, [ownCopy], library), ownCopy);
    }
  });

  it("an episode downloaded back keeps its copy's own key", () => {
    const restored = episode('restored-a', 'nf', NOW, { guid: restoredEpisodeGuid(audioKey), mediaUrl: 'file:///a.mp3' });
    assert.equal(findArchivedCopy(restored, undefined, [otherEpisode], archiveLibrary([])), otherEpisode);
    const capture = { episodeGuid: restored.guid, mediaUrl: restored.mediaUrl };
    assert.equal(findArchivedCopyForCapture(capture, [otherEpisode]), otherEpisode);
  });
});

describe('Archive: library and capture share one rule for audio-key copies', () => {
  const show = podcast('pb', 'Members Only', { feedUrl: 'https://private.example.com/feed.xml?token=t' });
  const ep = episode('pb1', 'pb', NOW, { mediaUrl: 'https://private.example.com/audio-1.mp3' });
  const capture = { feedUrl: show.feedUrl, episodeGuid: ep.guid, mediaUrl: ep.mediaUrl, episodeTitle: ep.title };
  const audioKey = computeEpisodeKey({ mediaUrl: ep.mediaUrl });
  const privateKey = archiveStoreIdentity(capture).episodeKey;
  const library = archiveLibrary([show, cafe]);

  it('gives the same answer for each copy through findArchivedCopy and findArchivedCopyForCapture', () => {
    const cases: [string, ArchivedEpisodeItem, boolean][] = [
      ['audio key, nothing listed', item({ episodeKey: audioKey }), true],
      ['audio key, its guid', item({ episodeKey: audioKey, guid: ep.guid }), true],
      ['audio key, another guid', item({ episodeKey: audioKey, guid: 'guid-other' }), false],
      // A copy that lists a feed is matched by feed and guid alone, even its own show's.
      ['audio key, its feed without a guid', item({ episodeKey: audioKey, feedUrl: show.feedUrl }), false],
      ['audio key, another feed', item({ episodeKey: audioKey, feedUrl: cafe.feedUrl, guid: ep.guid }), false],
      ['audio key, its feed and guid', item({ episodeKey: audioKey, feedUrl: show.feedUrl, guid: ep.guid }), true],
      ['private key, nothing listed', item({ episodeKey: privateKey }), true],
      ['private key, its guid', item({ episodeKey: privateKey, guid: ` ${ep.guid} ` }), true],
      ['private key, another guid', item({ episodeKey: privateKey, guid: 'guid-other' }), false],
      ['private key, another feed', item({ episodeKey: privateKey, feedUrl: cafe.feedUrl }), false],
      ['private key, its feed and guid', item({ episodeKey: privateKey, feedUrl: show.feedUrl, guid: ep.guid }), true],
    ];
    for (const [label, copy, owned] of cases) {
      const expected = owned ? copy : undefined;
      assert.equal(findArchivedCopy(ep, show, [copy], library), expected, `library: ${label}`);
      assert.equal(findArchivedCopyForCapture(capture, [copy]), expected, `capture: ${label}`);
    }
  });
});

describe('Archive: capture defers to the library for its episodes', () => {
  const moved = podcast('mv', 'Moved Show', { feedUrl: 'https://new.example.com/feed.xml' });
  const ep = episode('mv1', 'mv', NOW);
  const oldFeed = 'https://old.example.com/feed.xml';
  // Archived under the old address; only the show title ties it to the moved show.
  const copy = item({
    episodeKey: computeEpisodeKey({ feedUrl: oldFeed, guid: ep.guid }),
    feedUrl: oldFeed,
    guid: ep.guid,
    podcastTitle: 'Moved Show',
  });
  const capture = { feedUrl: moved.feedUrl, episodeGuid: ep.guid, mediaUrl: ep.mediaUrl, episodeTitle: ep.title };

  it('never archives again an episode the library shows as archived', () => {
    const library = archiveLibrary([moved]);
    assert.equal(findArchivedCopy(ep, moved, [copy], library), copy, 'its row shows it archived');
    assert.equal(findArchivedCopyForCapture(capture, [copy]), undefined, 'the capture keys alone miss it');
    assert.equal(findCopyBeforeArchiving(capture, [copy], { episode: ep, podcast: moved, library }), copy);
  });

  it('archives what the library shows as not archived, and matches other captures by their keys', () => {
    // Another library show has the title, so the title ties nothing.
    const twin = podcast('tw', 'Moved Show');
    const library = archiveLibrary([moved, twin]);
    assert.equal(findArchivedCopy(ep, moved, [copy], library), undefined);
    assert.equal(findCopyBeforeArchiving(capture, [copy], { episode: ep, podcast: moved, library }), undefined);
    const sameFeed = { ...capture, feedUrl: oldFeed };
    assert.equal(findCopyBeforeArchiving(sameFeed, [copy], undefined), copy);
  });
});

describe('Archive: a show saved with a login keys its private copies with its username', () => {
  const settings = { ...DEFAULT_PODCAST_SETTINGS, username: 'listener', hasPassword: true };
  const login = podcast('lg', 'Login Show', { settings });
  const ep = episode('lg1', 'lg', NOW);
  const capture = {
    feedUrl: login.feedUrl,
    episodeGuid: ep.guid,
    mediaUrl: ep.mediaUrl,
    episodeTitle: ep.title,
    username: 'listener',
    hasPassword: true,
  };
  const copy = item({ episodeKey: archiveStoreIdentity(capture).episodeKey });

  it('finds the copy in the library and at capture alike', () => {
    assert.equal(findArchivedCopy(ep, login, [copy], archiveLibrary([login])), copy);
    assert.equal(findArchivedCopyForCapture(capture, [copy]), copy);
  });

  it('is another source without the username, or with another', () => {
    const noName = { ...login, settings: { ...settings, username: '' } };
    const otherName = { ...login, settings: { ...settings, username: 'someone' } };
    for (const show of [noName, otherName]) {
      assert.equal(findArchivedCopy(ep, show, [copy], archiveLibrary([show])), undefined, show.settings.username);
      const input = { ...capture, username: show.settings.username };
      assert.equal(findArchivedCopyForCapture(input, [copy]), undefined, show.settings.username);
      assert.notEqual(archiveStoreIdentity(input).episodeKey, copy.episodeKey);
    }
  });
});

describe('Archive: a guid of spaces is no guid', () => {
  const feedUrl = 'https://feeds.example.com/plain.xml';
  const mediaUrl = 'https://cdn.example.com/plain.mp3';

  it('sends neither feed nor guid, keyed by the audio as the server reads it', () => {
    assert.deepEqual(archiveStoreIdentity({ feedUrl, episodeGuid: '   ', mediaUrl }), {
      episodeKey: computeEpisodeKey({ mediaUrl }),
    });
    assert.deepEqual(archiveStoreIdentity({ feedUrl, episodeGuid: ' g1 ', mediaUrl }), {
      episodeKey: computeEpisodeKey({ feedUrl, guid: 'g1' }),
      feedUrl,
      guid: 'g1',
    });
  });
});

describe('Archive: a listed guid is read trimmed, as every lookup reads it', () => {
  const libraryEp = episode('pad-ep', 'hf', NOW);
  const httpFeed = hardFork.feedUrl.replace('https://', 'http://');
  // Archived under the http feed, its guid listed with spaces around it.
  const padded = item({
    episodeKey: computeEpisodeKey({ feedUrl: httpFeed, guid: libraryEp.guid }),
    feedUrl: httpFeed,
    guid: ` ${libraryEp.guid}\n`,
  });

  it('finds the copy by feed and guid, in the library and at capture', () => {
    assert.equal(findArchivedCopy(libraryEp, hardFork, [padded], archiveLibrary([hardFork])), padded);
    const capture = { feedUrl: hardFork.feedUrl, episodeGuid: libraryEp.guid, mediaUrl: libraryEp.mediaUrl };
    assert.equal(findArchivedCopyForCapture(capture, [padded]), padded);
    assert.equal(sameEpisodeIdentity(padded), sameEpisodeIdentity({ feedUrl: hardFork.feedUrl, guid: libraryEp.guid }));
  });

  it('lists a guid of spaces as none', () => {
    assert.equal(sameEpisodeIdentity({ feedUrl: hardFork.feedUrl, guid: '   ' }), '');
  });
});

describe('Archive: a chapter read that finishes during the restore survives the commit (Carbon F8)', () => {
  const fileChapters = [{ id: 'c1', startMs: 1000, title: 'Intro' }];
  const fileSource = { kind: 'file' as const, uri: 'file:///ep.mp3', sizeBytes: 12_345 };
  // What importLocalMediaFile returned before any chapter read could answer: the empty list
  // the restore commit used to write over the chapters a concurrent read had just applied.
  const importRow: Pick<Episode, 'chapters' | 'chaptersSource'> = { chapters: [] };

  it('a read that finished before the commit carries its chapters over the import row', () => {
    const live: Pick<Episode, 'chapters' | 'chaptersSource'> = {
      chapters: fileChapters,
      chaptersSource: fileSource,
    };
    assert.deepEqual(carryLiveChapters(importRow, live), {
      chapters: fileChapters,
      chaptersSource: fileSource,
    });
  });

  it('a read that has not finished keeps the import row (no behavior change)', () => {
    const live: Pick<Episode, 'chapters' | 'chaptersSource'> = { chapters: [] };
    assert.deepEqual(carryLiveChapters(importRow, live), { chapters: [], chaptersSource: undefined });
    assert.deepEqual(carryLiveChapters(importRow, undefined), { chapters: [], chaptersSource: undefined });
  });

  it('the source follows the chapters it keeps', () => {
    const withSource: Pick<Episode, 'chapters' | 'chaptersSource'> = {
      chapters: fileChapters,
      chaptersSource: fileSource,
    };
    assert.deepEqual(carryLiveChapters(withSource, { chapters: [] }), {
      chapters: fileChapters,
      chaptersSource: fileSource,
    });
  });
});

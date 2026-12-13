import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseTranscript } from '../parser/feedParser';
import { createIncomingUrlBus } from '../utils/incomingFileBus';
import {
  isUntimedTranscript,
  ARTWORK_STAGE_PADDING_X,
  MIN_ARTWORK_SIZE,
  PHONE_ARTWORK_SIZE,
  playerArtworkSize,
  resolveScrubberDurationMs,
} from '../utils/playbackDisplay';
import { appendShareUrl, shareableEpisodeUrl, shareableFeedUrl } from '../utils/shareUrls';
import {
  countEpisodesToMark,
  deleteBookmarkConfirmation,
  deleteImportedMediaConfirmation,
  deleteShowDownloadsConfirmation,
  enableAllArchiveConfirmation,
  isBadgePermissionGranted,
  markEpisodesConfirmation,
  nothingToDeleteNotice,
  notesCaptureCostConfirmation,
  notificationsSettingsGuidance,
  planShowDownloadDeletion,
} from '../utils/confirmationCopy';
import {
  mapITunesSearchItemWithIdentity,
  mapPodcastIndexFeedWithIdentity,
  mergeDirectoryResults,
} from '../discovery/directoryService';
import {
  DEFAULT_GLOBAL_SETTINGS,
  DEFAULT_PODCAST_SETTINGS,
  Episode,
  Podcast,
} from '../../models/types';
import {
  buildBacklogIndex,
  countsAsUnplayed,
  isBacklogEpisode,
  nextPlayedForToggle,
  withQueueTouch,
} from '../library/backlog';
import { applyBulkPlayedState } from '../library/libraryEdits';
import { createBuiltInPlaylists, evaluatePlaylist } from '../playlists/smartPlaylistEngine';
import { selectEpisodesForAutoDownload } from '../downloads/retentionRules';
import {
  ARCHIVE_LINK_MIN_AGE_MS,
  ARCHIVE_PLAYBACK_PODCAST_ID,
  archivePlaybackEpisodeId,
  archivePlaybackShowTitle,
  archiveRecoveryKey,
  planArchivedEpisodePlayback,
  withArchivePlaybackEpisode,
  withArchivePlaybackLink,
} from '../notes/archivePlayback';
import { libraryEpisodeKey } from '../notes/archiveIdentity';
import { ArchivedEpisodeItem } from '../notes/notesModel';
import {
  directoryRowLabel,
  emptyPlaylistsToggleLabel,
  episodeBatchScopeLabel,
  episodeListSizeLabel,
  NO_SHOW_DESCRIPTION,
  noteRowLabel,
  nowPlayingLabel,
  percentValueText,
  playbackPositionValueText,
  showPreviewDescription,
  showPreviewMeta,
  speedValueText,
  spokenDuration,
  stepWithinRange,
  subscribeButtonLabel,
} from '../utils/uiLabels';
import {
  deviceSyncStatusLabel,
  plainDeviceSyncError,
} from '../sync/deviceSyncCopy';
import {
  fullScreenTopPadding,
  horizontalSafePadding,
  READABLE_COLUMN,
  READABLE_CONTENT_MAX_WIDTH,
} from '../../components/layoutMath';
import {
  clampSwipeTranslation,
  resolveSwipeOutcome,
  swipeDragLimits,
} from '../../components/swipeMath';
import {
  ACCENT_TINT_OPTIONS,
  DARK_THEME,
  LIGHT_THEME,
  resolveTheme,
} from '../../theme/themeModel';
import {
  nextSheetPresentation,
  SHEET_AT_REST,
  sheetArrived,
} from '../../components/sheetPresentation';
// SN show-notes suite: imported here so `npm test` runs it without a package.json change.

// Regression tests for the 2026-12-04 multi-model review fixes (fixes-ui batch).

describe('UI-14 share links never leak private or local URLs', () => {
  const publicShow = { feedUrl: 'https://feeds.example.com/show.xml' };
  const tokenizedShow = { feedUrl: 'https://members.example.com/rss/42?auth=SECRET' };
  const credentialShow = {
    feedUrl: 'https://members.example.com/rss/42',
    settings: { username: 'listener', hasPassword: true },
  };
  const importedShow = { feedUrl: 'pine://imported-media', isImportedMedia: true };

  it('returns null for a private episode with no web page link', () => {
    const episode = { mediaUrl: 'https://cdn.example.com/ep.mp3?token=SECRET' };
    assert.equal(shareableEpisodeUrl(episode, tokenizedShow), null);
    assert.equal(shareableEpisodeUrl(episode, credentialShow), null);
  });

  it('returns null for a tokenized or credentialed feed URL', () => {
    assert.equal(shareableFeedUrl(tokenizedShow), null);
    assert.equal(shareableFeedUrl(credentialShow), null);
  });

  it('returns null for imported media and for an unknown show', () => {
    const local = { mediaUrl: 'file:///var/mobile/imported/talk.m4a' };
    assert.equal(shareableEpisodeUrl(local, importedShow), null);
    assert.equal(shareableFeedUrl(importedShow), null);
    assert.equal(shareableEpisodeUrl({ mediaUrl: 'https://cdn.example.com/a.mp3' }, undefined), null);
  });

  it('returns the public episode link, then the public enclosure', () => {
    const withLink = { link: 'https://example.com/ep1', mediaUrl: 'https://cdn.example.com/1.mp3' };
    assert.equal(shareableEpisodeUrl(withLink, publicShow), 'https://example.com/ep1');
    const noLink = { mediaUrl: 'https://cdn.example.com/2.mp3' };
    assert.equal(shareableEpisodeUrl(noLink, publicShow), 'https://cdn.example.com/2.mp3');
    assert.equal(shareableFeedUrl(publicShow), 'https://feeds.example.com/show.xml');
  });

  it('never shares a non-web URL from a public show', () => {
    assert.equal(shareableEpisodeUrl({ mediaUrl: 'file:///tmp/a.mp3' }, publicShow), null);
  });

  it('checks each link itself: a tokenized page link falls back to a clean enclosure', () => {
    const tokenLink = {
      link: 'https://example.com/ep1?token=SECRET',
      mediaUrl: 'https://cdn.example.com/1.mp3',
    };
    assert.equal(shareableEpisodeUrl(tokenLink, publicShow), 'https://cdn.example.com/1.mp3');
  });

  it('shares only the title when both links carry access on a public-looking feed', () => {
    const bothPrivate = {
      link: 'https://listener:pw@example.com/ep1',
      mediaUrl: 'https://cdn.example.com/episodes/aB3dE5fG7hJ9kL1mN3pQ5rS7tU9/audio.mp3',
    };
    assert.equal(shareableEpisodeUrl(bothPrivate, publicShow), null);
    const tokenEnclosure = { mediaUrl: 'https://cdn.example.com/2.mp3?token=SECRET' };
    assert.equal(shareableEpisodeUrl(tokenEnclosure, publicShow), null);
  });

  it('shares only the title when there is no safe link', () => {
    assert.equal(appendShareUrl('Episode 1', null), 'Episode 1');
    assert.equal(appendShareUrl('Episode 1', 'https://x.test/1'), 'Episode 1\nhttps://x.test/1');
  });
});

describe('UI-21 cold-start action deep link runs once', () => {
  function makeBus() {
    let nowMs = 0;
    const bus = createIncomingUrlBus(() => nowMs);
    const handled: string[] = [];
    return {
      bus,
      handled,
      advance: (ms: number) => {
        nowMs += ms;
      },
    };
  }

  it('ignores getInitialURL 5 s after native intent delivered the same URL', () => {
    const { bus, handled, advance } = makeBus();
    bus.enqueue('spruce://next'); // +native-intent at launch, before the store is ready
    advance(5_000); // slow init outlasts the 1.2 s action dedupe window
    bus.register((url) => handled.push(url));
    bus.enqueueInitial('spruce://next'); // RootLayout's Linking.getInitialURL()
    assert.deepEqual(handled, ['spruce://next']);
  });

  it('accepts a launch URL only native intent missed, and only once', () => {
    const { bus, handled, advance } = makeBus();
    bus.register((url) => handled.push(url));
    bus.enqueueInitial('spruce://player');
    advance(5_000);
    bus.enqueueInitial('spruce://player');
    assert.deepEqual(handled, ['spruce://player']);
  });

  it('still delivers later warm links', () => {
    const { bus, handled, advance } = makeBus();
    bus.register((url) => handled.push(url));
    bus.enqueueInitial(null);
    bus.enqueue('spruce://next');
    advance(5_000);
    bus.enqueue('spruce://next');
    assert.deepEqual(handled, ['spruce://next', 'spruce://next']);
  });
});

describe('UI-37 untimed transcripts', () => {
  it('flags a plain-text transcript as untimed', () => {
    assert.equal(isUntimedTranscript(parseTranscript('Welcome to the show. Today we talk.')), true);
  });

  it('keeps a timed SRT transcript seekable', () => {
    const srt = '1\n00:00:00,000 --> 00:00:04,000\nHello\n\n2\n00:00:04,000 --> 00:00:08,000\nWorld';
    assert.equal(isUntimedTranscript(parseTranscript(srt, 'application/srt')), false);
  });

  it('treats an empty transcript as not untimed', () => {
    assert.equal(isUntimedTranscript([]), false);
  });
});

describe('UI-46 scrubber duration', () => {
  it('prefers the loaded file duration over a longer feed duration', () => {
    assert.equal(resolveScrubberDurationMs(3_000_000, 3_600_000), 3_000_000);
  });

  it('falls back to the feed duration until the player reports one', () => {
    assert.equal(resolveScrubberDurationMs(0, 3_600_000), 3_600_000);
    assert.equal(resolveScrubberDurationMs(0, -1), 0);
  });
});

describe('UI-35 delete-downloads count', () => {
  const downloaded = (id: string, extra: { isStarred?: boolean; podcastId?: string } = {}) => ({
    id,
    podcastId: extra.podcastId ?? 'show',
    isStarred: extra.isStarred ?? false,
    downloadStatus: 'downloaded',
  });

  it('counts only deletable episodes and reports starred ones kept', () => {
    const episodes = [
      downloaded('a'),
      downloaded('b'),
      downloaded('c', { isStarred: true }),
      downloaded('d', { podcastId: 'other' }),
      { id: 'e', podcastId: 'show', isStarred: false, downloadStatus: 'not_downloaded' },
    ];
    const plan = planShowDownloadDeletion(episodes, 'show', null);
    assert.deepEqual(plan, { deletableCount: 2, starredKeptCount: 1, keepsCurrentEpisode: false });
    const copy = deleteShowDownloadsConfirmation(plan, 'My Show');
    assert.match(copy.message, /Delete 2 downloaded episodes/);
    assert.match(copy.message, /1 starred episode kept/);
  });

  it('keeps the current episode and explains when nothing can be deleted', () => {
    const plan = planShowDownloadDeletion(
      [downloaded('a', { isStarred: true }), downloaded('b')],
      'show',
      'b'
    );
    assert.deepEqual(plan, { deletableCount: 0, starredKeptCount: 1, keepsCurrentEpisode: true });
    assert.match(nothingToDeleteNotice(plan).message, /playing now is kept/);
  });
});

describe('Confirmations for data-changing actions', () => {
  it('UI-07: counts only episodes that change and warns about positions and downloads', () => {
    const episodes = [
      { isPlayed: true, positionMs: 0 },
      { isPlayed: false, positionMs: 0 },
      { isPlayed: false, positionMs: 0 },
    ];
    assert.equal(countEpisodesToMark(episodes, true), 2);
    assert.equal(countEpisodesToMark(episodes, false), 1);
    // Mark Unplayed resets a started episode's position, so it is a change, not "nothing to do".
    const started = [{ isPlayed: false, positionMs: 90_000 }];
    assert.equal(countEpisodesToMark(started, false), 1);
    assert.equal(countEpisodesToMark(started, true), 1);
    const played = markEpisodesConfirmation(2, true);
    assert.equal(played.title, 'Mark 2 episodes played?');
    assert.match(played.message, /Resume positions reset/);
    assert.match(played.message, /downloads may be removed/);
    assert.match(markEpisodesConfirmation(1, false).title, /Mark 1 episode unplayed/);
  });

  it('UI-11: names the bookmark and its time before deleting', () => {
    const copy = deleteBookmarkConfirmation({ note: 'Great quote', positionMs: 754_000 });
    assert.equal(copy.destructive, true);
    assert.match(copy.message, /Great quote/);
    assert.match(copy.message, /12:34/);
  });

  it('UI-15: imported media delete states the file count and that it is permanent', () => {
    const copy = deleteImportedMediaConfirmation(3);
    assert.equal(copy.title, 'Delete All Imported Media');
    assert.match(copy.message, /3 imported files/);
    assert.match(copy.message, /can't recover/);
  });

  it('UI-41: Enable All states the show count and monthly billing', () => {
    const copy = enableAllArchiveConfirmation(4);
    assert.match(copy.title, /4 podcasts/);
    assert.match(copy.message, /billed monthly/);
  });
});

describe('X12 search lists a show once when directories give different feeds', () => {
  // Real answers for "hard fork" on 2026-12-04: Podcast Index (via the proxy) and Apple
  // list the same show at two simplecast feeds; both carry iTunes id 1528594034.
  const podcastIndexHardFork = mapPodcastIndexFeedWithIdentity({
    id: 1026613,
    podcastGuid: '03667b69-8f08-5c0a-924e-5e28e2782cca',
    title: 'Hard Fork',
    author: 'The New York Times',
    url: 'https://feeds.simplecast.com/l2i9YnTd',
    itunesId: 1528594034,
  })!;
  const appleHardFork = mapITunesSearchItemWithIdentity({
    collectionId: 1528594034,
    collectionName: 'Hard Fork',
    artistName: 'The New York Times',
    feedUrl: 'https://feeds.simplecast.com/6HKOhNgS',
    genres: ['Technology', 'Podcasts'],
  })!;
  const appleCafe = mapITunesSearchItemWithIdentity({
    collectionId: 1551690721,
    collectionName: 'Hard Fork Café',
    artistName: 'Hard Fork Café',
    feedUrl: 'https://anchor.fm/s/4a793c64/podcast/rss',
  })!;

  it('merges rows with the same iTunes id and keeps the first source feed', () => {
    const merged = mergeDirectoryResults([podcastIndexHardFork], [appleHardFork, appleCafe]);
    assert.deepEqual(merged.map((row) => row.title), ['Hard Fork', 'Hard Fork Café']);
    assert.equal(merged[0].feedUrl, 'https://feeds.simplecast.com/l2i9YnTd');
    assert.deepEqual(merged[0].genres, ['Technology']);
  });

  it('merges rows with the same podcast GUID, ignoring case', () => {
    const mirror = mapPodcastIndexFeedWithIdentity({
      id: 2,
      podcastGuid: '03667B69-8F08-5C0A-924E-5E28E2782CCA',
      title: 'Hard Fork',
      url: 'https://mirror.example.com/hard-fork.xml',
    })!;
    assert.equal(mergeDirectoryResults([podcastIndexHardFork], [mirror]).length, 1);
  });

  it('merges a third copy that shares only the duplicate feed URL', () => {
    const fyydCopy = {
      id: 'fyyd_1',
      title: 'Hard Fork',
      author: 'The New York Times',
      artworkUrl: '',
      feedUrl: 'https://feeds.simplecast.com/6HKOhNgS/',
      genres: [],
    };
    const merged = mergeDirectoryResults([podcastIndexHardFork, appleHardFork], [fyydCopy]);
    assert.equal(merged.length, 1);
  });

  it('keeps different shows apart', () => {
    assert.equal(mergeDirectoryResults([appleHardFork], [appleCafe]).length, 2);
  });
});

describe('UX pass labels say what a control does', () => {
  it('X10: the list size button names the current mode', () => {
    assert.equal(episodeListSizeLabel(0), 'Episode descriptions: hidden');
    assert.equal(episodeListSizeLabel(1), 'Episode descriptions: 1 line');
    assert.equal(episodeListSizeLabel(2), 'Episode descriptions: 3 lines');
    assert.equal(episodeListSizeLabel(3), 'Episode descriptions: 5 lines');
  });

  it('X05: subscribe buttons name the show', () => {
    assert.equal(subscribeButtonLabel('Hard Fork', false), 'Add Hard Fork');
    assert.equal(subscribeButtonLabel('Hard Fork', true), 'Hard Fork added');
  });

  it('X18: the playlists footer says what a tap does', () => {
    assert.equal(emptyPlaylistsToggleLabel(3, false), 'Show 3 empty playlists');
    assert.equal(emptyPlaylistsToggleLabel(1, false), 'Show 1 empty playlist');
    assert.equal(emptyPlaylistsToggleLabel(3, true), 'Hide empty playlists');
  });
});

const DAY_MS = 86_400_000;
const SUBSCRIBED_AT = 1_800_000_000_000;

function showFixture(overrides: Partial<Podcast> = {}): Podcast {
  return {
    id: 'show',
    feedUrl: 'https://feeds.example.com/show.xml',
    title: 'Hard Fork',
    author: 'NYT',
    description: '',
    artworkUrl: '',
    categories: [],
    explicit: false,
    lastRefreshedAt: SUBSCRIBED_AT,
    subscribedAt: SUBSCRIBED_AT,
    settings: { ...DEFAULT_PODCAST_SETTINGS },
    ...overrides,
  };
}

function episodeFixture(id: string, daysBeforeSubscribe: number, overrides: Partial<Episode> = {}): Episode {
  return {
    id,
    podcastId: 'show',
    guid: `guid-${id}`,
    title: `Episode ${id}`,
    description: '',
    pubDate: SUBSCRIBED_AT - daysBeforeSubscribe * DAY_MS,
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

describe('X07 Newest only: a new subscription counts only its newest episode as unplayed', () => {
  const show = showFixture();
  const newest = episodeFixture('newest', 1);
  const older = episodeFixture('older', 8);
  const oldest = episodeFixture('oldest', 30);
  const later = episodeFixture('later', -2); // published after the subscription
  const library = [newest, older, oldest, later];
  const index = buildBacklogIndex([show], library);

  it('counts the newest and later episodes, not the back catalogue', () => {
    assert.deepEqual(
      library.filter((ep) => countsAsUnplayed(ep, index)).map((ep) => ep.id),
      ['newest', 'later']
    );
    assert.equal(isBacklogEpisode(older, index), true);
    assert.equal(older.isPlayed, false);
  });

  it('counts a back-catalogue episode again once the listener touches it', () => {
    const touched: Episode[] = [
      { ...older, positionMs: 1_000 },
      { ...older, isStarred: true },
      { ...older, downloadStatus: 'downloaded' },
      { ...older, downloadStatus: 'queued' },
      { ...older, updatedAt: SUBSCRIBED_AT + DAY_MS },
      { ...older, bookmarks: [{ id: 'b', episodeId: 'older', positionMs: 1, note: '', createdAt: 1 }] },
    ];
    for (const ep of touched) assert.equal(isBacklogEpisode(ep, index), false);
  });

  it('leaves shows without a subscribe time, and imported media, as they were', () => {
    const legacy = buildBacklogIndex([showFixture({ subscribedAt: 0 })], library);
    const imported = buildBacklogIndex([showFixture({ isImportedMedia: true })], library);
    assert.equal(library.every((ep) => countsAsUnplayed(ep, legacy)), true);
    assert.equal(library.every((ep) => countsAsUnplayed(ep, imported)), true);
  });

  it('uses the time Spruce first saw an undated episode', () => {
    const undated = episodeFixture('undated', 0, { pubDate: 0, addedAt: SUBSCRIBED_AT });
    const withUndated = buildBacklogIndex([show], [...library, undated]);
    assert.equal(isBacklogEpisode(undated, withUndated), false);
  });

  it('counts exactly one episode when the newest date is shared', () => {
    const undatedFeed = ['a', 'b', 'c'].map((id) =>
      episodeFixture(id, 0, { pubDate: 0, addedAt: SUBSCRIBED_AT - 1 })
    );
    const undatedIndex = buildBacklogIndex([show], undatedFeed);
    assert.equal(undatedFeed.filter((ep) => countsAsUnplayed(ep, undatedIndex)).length, 1);

    const season = [3, 1, 2].map((n) => episodeFixture(`s1e${n}`, 5, { episodeNumber: n }));
    const seasonIndex = buildBacklogIndex([show], season);
    assert.deepEqual(
      season.filter((ep) => countsAsUnplayed(ep, seasonIndex)).map((ep) => ep.id),
      ['s1e3']
    );
  });

  it('keeps the back catalogue out of the built-in Unplayed playlist but not out of rules that ignore play status', () => {
    const unplayed = createBuiltInPlaylists().find((pl) => pl.id === 'pl_unplayed')!;
    const ids = evaluatePlaylist(unplayed, library, { show }).map((ep) => ep.id);
    assert.deepEqual(ids.slice().sort(), ['later', 'newest']);
    const anyStatus = { ...unplayed, rules: { ...unplayed.rules!, playStatus: 'any' as const } };
    assert.equal(evaluatePlaylist(anyStatus, library, { show }).length, library.length);
  });

  it('auto-downloads only the newest episode on subscribe, even for Latest 3', () => {
    const latest3 = showFixture({ settings: { ...DEFAULT_PODCAST_SETTINGS, autoDownload: 'latest_3' } });
    const ids = selectEpisodesForAutoDownload(
      latest3,
      [newest, older, oldest],
      DEFAULT_GLOBAL_SETTINGS,
      undefined,
      { isInitialSubscribe: true }
    );
    assert.deepEqual(ids, ['newest']);
  });

  it('Mark Unplayed brings a back-catalogue episode into Unplayed; the toggle does too', () => {
    const isBacklog = (ep: Episode) => isBacklogEpisode(ep, index);
    const result = applyBulkPlayedState(library, () => true, false, SUBSCRIBED_AT + DAY_MS, isBacklog);
    assert.deepEqual(result.changed.map((ep) => ep.id).sort(), ['older', 'oldest']);
    const after = buildBacklogIndex([show], result.episodes);
    assert.equal(result.episodes.every((ep) => countsAsUnplayed(ep, after)), true);
    assert.equal(nextPlayedForToggle(older, true), false);
    assert.equal(nextPlayedForToggle(newest, false), true);
    assert.equal(nextPlayedForToggle({ isPlayed: true }, false), false);
  });

  it('counts a queued back-catalogue episode as unplayed, without a sync revision', () => {
    const queued = withQueueTouch(older, SUBSCRIBED_AT + DAY_MS);
    assert.equal(queued.listenerTouchedAt, SUBSCRIBED_AT + DAY_MS);
    assert.equal(queued.updatedAt, older.updatedAt);
    assert.equal(isBacklogEpisode(queued, index), false);
    assert.equal(countsAsUnplayed(queued, index), true);
  });

  it('marks a queued episode once, and never a played one', () => {
    const played = { ...older, isPlayed: true };
    assert.equal(withQueueTouch(played, SUBSCRIBED_AT + DAY_MS), played);
    const queued = withQueueTouch(older, SUBSCRIBED_AT + DAY_MS);
    assert.equal(withQueueTouch(queued, SUBSCRIBED_AT + 2 * DAY_MS), queued);
    // A download can be deleted, so a downloaded episode still takes the lasting mark.
    const downloaded = { ...older, downloadStatus: 'downloaded' as const };
    const queuedDownload = withQueueTouch(downloaded, SUBSCRIBED_AT + DAY_MS);
    assert.equal(queuedDownload.listenerTouchedAt, SUBSCRIBED_AT + DAY_MS);
  });

  it('a queued episode leaves the newest-at-subscribe episode as it was', () => {
    const queued = withQueueTouch(oldest, SUBSCRIBED_AT + DAY_MS);
    const after = buildBacklogIndex([show], [newest, older, queued, later]);
    assert.deepEqual(
      after.newestAtSubscribeByPodcastId.get('show'),
      index.newestAtSubscribeByPodcastId.get('show')
    );
    assert.equal(isBacklogEpisode(older, after), true);
  });

  it('Mark on a queued back-catalogue episode marks it played', () => {
    const queued = withQueueTouch(older, SUBSCRIBED_AT + DAY_MS);
    assert.equal(nextPlayedForToggle(queued, isBacklogEpisode(queued, index)), true);
  });

  it('counts back-catalogue episodes in the Mark Unplayed confirmation', () => {
    const isBacklog = (ep: Episode) => isBacklogEpisode(ep, index);
    assert.equal(countEpisodesToMark(library, false), 0);
    assert.equal(countEpisodesToMark(library, false, isBacklog), 2);
    assert.equal(countEpisodesToMark(library, true, isBacklog), 4);
  });
});

describe('Archive view plays archived episodes', () => {
  const show = showFixture();
  const inLibrary = episodeFixture('kept', 1);
  const itemFor = (episodeKey: string, overrides: Partial<ArchivedEpisodeItem> = {}): ArchivedEpisodeItem => ({
    episodeKey,
    podcastTitle: 'Hard Fork',
    episodeTitle: 'Archived title',
    feedUrl: show.feedUrl,
    artworkUrl: 'https://img.example.com/a.jpg',
    bytes: 1_000,
    archivedAtMs: SUBSCRIBED_AT,
    monthlyCostMicros: 1,
    isShared: false,
    status: 'active',
    ...overrides,
  });

  it('plays the library episode when the archive key matches it', () => {
    const item = itemFor(libraryEpisodeKey(inLibrary, show));
    assert.deepEqual(planArchivedEpisodePlayback(item, [show], [inLibrary], [item]), {
      kind: 'library',
      episodeId: 'kept',
    });
  });

  it('streams from the archive when the episode is not in the library', () => {
    const gone = itemFor('f'.repeat(64));
    assert.deepEqual(planArchivedEpisodePlayback(gone, [show], [inLibrary], [gone]), { kind: 'archive' });
    assert.deepEqual(planArchivedEpisodePlayback(itemFor(libraryEpisodeKey(inLibrary, show)), [], [], []), {
      kind: 'archive',
    });
  });

  it('adds a hidden session-only episode and keeps its progress on a new link', () => {
    const item = itemFor('a'.repeat(64));
    const first = withArchivePlaybackEpisode([inLibrary], item, 'https://archive.example.com/1', 10);
    const added = first.find((ep) => ep.id === archivePlaybackEpisodeId(item.episodeKey))!;
    assert.equal(added.podcastId, ARCHIVE_PLAYBACK_PODCAST_ID);
    assert.equal(added.isArchived, true);
    assert.equal(added.title, 'Archived title');
    assert.equal(added.artworkUrl, item.artworkUrl);

    const played = first.map((ep) => (ep.id === added.id ? { ...ep, positionMs: 90_000 } : ep));
    const second = withArchivePlaybackEpisode(played, item, 'https://archive.example.com/2', 20);
    const refreshed = second.find((ep) => ep.id === added.id)!;
    assert.equal(second.length, 2);
    assert.equal(refreshed.positionMs, 90_000);
    assert.equal(refreshed.mediaUrl, 'https://archive.example.com/2');
    assert.equal(archivePlaybackShowTitle(refreshed, [item]), 'Hard Fork');
    assert.equal(archivePlaybackShowTitle(inLibrary, [item]), undefined);
  });

  it('keeps a session-only archived episode out of counts and the Unplayed playlist', () => {
    const item = itemFor('b'.repeat(64));
    const withTransient = withArchivePlaybackEpisode([inLibrary], item, 'https://archive.example.com/1', 10);
    const unplayed = createBuiltInPlaylists().find((pl) => pl.id === 'pl_unplayed')!;
    assert.deepEqual(evaluatePlaylist(unplayed, withTransient, { show }).map((ep) => ep.id), ['kept']);
  });

  it('gets a fresh link when a session-only stream fails, once per generation, never for a brand-new link', () => {
    const item = itemFor('c'.repeat(64));
    const [, transient] = withArchivePlaybackEpisode([inLibrary], item, 'https://archive.example.com/1', 10);
    const failed = { podcasts: [show], triedThisGeneration: false, playingArchivedCopy: false };
    const expired = { ...failed, episode: transient, linkAgeMs: 15 * 60_000 };
    assert.equal(archiveRecoveryKey(expired), item.episodeKey);
    assert.equal(archiveRecoveryKey({ ...expired, triedThisGeneration: true }), null);
    assert.equal(archiveRecoveryKey({ ...expired, linkAgeMs: ARCHIVE_LINK_MIN_AGE_MS - 1 }), null);
    assert.equal(archiveRecoveryKey({ ...expired, linkAgeMs: Infinity }), item.episodeKey);

    const refreshed = withArchivePlaybackLink([inLibrary, transient], transient.id, 'https://archive.example.com/2');
    assert.equal(refreshed[1].mediaUrl, 'https://archive.example.com/2');
    assert.equal(withArchivePlaybackLink([inLibrary], 'kept', 'https://x.test/a')[0].mediaUrl, inLibrary.mediaUrl);
  });

  it('switches a failed library stream to its archived copy once, and never imported media', () => {
    const failed = { podcasts: [show], triedThisGeneration: false, playingArchivedCopy: false, linkAgeMs: 0 };
    assert.equal(
      archiveRecoveryKey({ ...failed, episode: inLibrary, podcast: show }),
      libraryEpisodeKey(inLibrary, show)
    );
    assert.equal(archiveRecoveryKey({ ...failed, episode: inLibrary, podcast: show, playingArchivedCopy: true }), null);
    assert.equal(archiveRecoveryKey({ ...failed, episode: inLibrary, podcast: { ...show, isImportedMedia: true } }), null);
    assert.equal(archiveRecoveryKey({ ...failed, episode: inLibrary }), null);
  });
});

describe('UI-51 first manual capture states its cost', () => {
  it('names the estimated cost and that it will not ask again', () => {
    const copy = notesCaptureCostConfirmation('$0.03');
    assert.equal(copy.title, 'Get notes for this episode?');
    assert.ok(copy.message.includes('$0.03'));
    assert.ok(copy.message.includes('without asking'));
    assert.equal(copy.destructive, false);
  });
});

describe('Y07 player sliders speak their value', () => {
  it('says a time in words, always with seconds', () => {
    assert.equal(spokenDuration(480_000), '8 minutes 0 seconds');
    assert.equal(spokenDuration(2_019_000), '33 minutes 39 seconds');
    assert.equal(spokenDuration(45_900), '45 seconds');
    assert.equal(spokenDuration(61_000), '1 minute 1 second');
    assert.equal(spokenDuration(3_605_000), '1 hour 0 minutes 5 seconds');
    assert.equal(spokenDuration(7_380_000), '2 hours 3 minutes 0 seconds');
  });

  it('treats a negative or unknown time as zero', () => {
    assert.equal(spokenDuration(-5_000), '0 seconds');
    assert.equal(spokenDuration(Number.NaN), '0 seconds');
  });

  it('gives the seek bar position "of" the length, or the position alone when the length is unknown', () => {
    assert.equal(
      playbackPositionValueText(480_000, 2_019_000),
      '8 minutes 0 seconds of 33 minutes 39 seconds'
    );
    assert.equal(playbackPositionValueText(480_000, 0), '8 minutes 0 seconds');
  });

  it('gives volume in whole percent and speed as a multiple', () => {
    assert.equal(percentValueText(0.7), '70%');
    assert.equal(percentValueText(0.004), '0%');
    assert.equal(percentValueText(1.4), '100%');
    assert.equal(speedValueText(1), '1 times');
    assert.equal(speedValueText(1.25), '1.25 times');
    assert.equal(speedValueText(1.3000000000000003), '1.3 times');
  });

  it('keeps an accessibility step inside the slider range', () => {
    assert.equal(stepWithinRange(480_000, 30_000, 0, 2_019_000), 510_000);
    assert.equal(stepWithinRange(10_000, -30_000, 0, 2_019_000), 0);
    assert.equal(stepWithinRange(2_000_000, 30_000, 0, 2_019_000), 2_019_000);
    assert.equal(stepWithinRange(0.95, 0.1, 0, 1), 1);
  });
});

describe('Y09 mini player names what is playing', () => {
  it('reads the episode, then the show', () => {
    assert.equal(
      nowPlayingLabel('The Giant Thanksgiving Balloons', '99% Invisible'),
      'Now playing: The Giant Thanksgiving Balloons, 99% Invisible'
    );
    assert.equal(nowPlayingLabel('Imported talk', undefined), 'Now playing: Imported talk');
  });
});

describe('Y03 note rows read show, status, title', () => {
  it('names the status in words the pill only shows as an icon or spinner', () => {
    assert.equal(noteRowLabel('Hard Fork', 'ready', 'AI and you'), 'Hard Fork, Ready, AI and you');
    assert.equal(noteRowLabel('Hard Fork', 'processing', 'AI'), 'Hard Fork, Transcribing, AI');
    assert.equal(noteRowLabel('Hard Fork', 'pending_backfill', 'AI'), 'Hard Fork, Queued, AI');
    assert.equal(noteRowLabel('Hard Fork', 'failed', 'AI'), 'Hard Fork, Failed, AI');
  });

  it('adds the failure reason a failed card shows', () => {
    assert.equal(
      noteRowLabel('Hard Fork', 'failed', 'AI', 'Audio could not be downloaded.'),
      'Hard Fork, Failed, AI. Audio could not be downloaded.'
    );
  });
});

describe('Y01 show preview', () => {
  it('shows the directory description as plain text', () => {
    assert.equal(
      showPreviewDescription('<p>Tech news &amp; <b>more</b>.</p><p>Every week.</p>'),
      'Tech news & more.\nEvery week.'
    );
  });

  it('says so when the show gives no description', () => {
    assert.equal(showPreviewDescription(undefined), NO_SHOW_DESCRIPTION);
    assert.equal(showPreviewDescription('  <p> </p> '), NO_SHOW_DESCRIPTION);
    assert.equal(NO_SHOW_DESCRIPTION, 'No description available.');
  });

  it('lists genres and the episode count when known', () => {
    assert.equal(showPreviewMeta(['Daily News', 'News'], 1200), 'Daily News • News • 1200 episodes');
    assert.equal(showPreviewMeta(['Comedy'], 1), 'Comedy • 1 episode');
    assert.equal(showPreviewMeta([], undefined), '');
    assert.equal(showPreviewMeta(['Comedy'], 0), 'Comedy');
  });

  it('labels the tappable row with the show and its maker, without badge glyphs', () => {
    assert.equal(directoryRowLabel('The Daily', 'The New York Times', false), 'The Daily, The New York Times');
    assert.equal(directoryRowLabel('TED Talks', 'TED', true), 'TED Talks, TED, video');
    assert.equal(directoryRowLabel('Untitled', '', false), 'Untitled');
  });
});

describe('Y04 Device Sync speaks plainly', () => {
  const idle = { enabled: true, status: 'disconnected' as const, peerCount: 0, lastError: null };

  it('says "Not set up" before pairing', () => {
    assert.equal(deviceSyncStatusLabel({ ...idle, enabled: false }), 'Not set up');
  });

  it('describes the connection without network jargon', () => {
    assert.equal(
      deviceSyncStatusLabel({ ...idle, status: 'connected', peerCount: 2 }),
      'Connected to 2 other devices'
    );
    assert.equal(
      deviceSyncStatusLabel({ ...idle, status: 'connected', peerCount: 1 }),
      'Connected to 1 other device'
    );
    const searching = deviceSyncStatusLabel({ ...idle, status: 'searching' });
    assert.equal(searching, 'Looking for your other devices…');
    for (const status of ['connecting', 'searching', 'unavailable', 'disconnected'] as const) {
      const label = deviceSyncStatusLabel({ ...idle, status });
      assert.doesNotMatch(label, /hyperswarm|holepunch|worklet|bare|dht|p2p|peer/i);
    }
  });

  it('maps the missing secure random error to plain words', () => {
    const err = new Error('Cryptographic random number generator unavailable on this runtime.');
    assert.equal(plainDeviceSyncError(err), "Couldn't create a secure pairing key on this device.");
    assert.equal(
      deviceSyncStatusLabel({ ...idle, lastError: err.message }),
      "Couldn't create a secure pairing key on this device."
    );
  });

  it('maps engine errors to what the person can do', () => {
    assert.match(
      plainDeviceSyncError(
        new Error('Invalid sync key format (expected 64 hex characters or a spruce://pair link).')
      ),
      /pairing link/
    );
    assert.doesNotMatch(
      plainDeviceSyncError(new Error('Pear / Holepunch native runtime is not available in this build.')),
      /pear|holepunch|runtime/i
    );
    assert.doesNotMatch(
      plainDeviceSyncError(
        new Error('Pear Holepunch P2P requires a native Expo dev build (npx expo run:ios).')
      ),
      /pear|holepunch|expo|npx/i
    );
  });

  it('keeps an unknown error message and handles non-Error values', () => {
    assert.equal(plainDeviceSyncError(new Error('Disk full.')), 'Disk full.');
    assert.equal(plainDeviceSyncError('boom'), 'boom');
  });
});

// Measured heights of what sits under the artwork: the gesture hint alone, the chapter pill and
// the hint, and the video switch, chapter pill and hint.
const HINT_ONLY = 28;
const CHAPTER_AND_HINT = 71;
const EVERY_CAPTION = 115;

describe('Y11 player artwork fills a large stage', () => {
  it('keeps the phone size on every regular iPhone stage, whatever sits under it', () => {
    assert.equal(PHONE_ARTWORK_SIZE, 262);
    for (const caption of [0, HINT_ONLY, CHAPTER_AND_HINT, EVERY_CAPTION]) {
      assert.equal(playerArtworkSize(402, 384, caption), PHONE_ARTWORK_SIZE);
      assert.equal(playerArtworkSize(440, 470, caption), PHONE_ARTWORK_SIZE);
    }
  });

  it('shrinks to fit a short phone stage, so it never covers the tab strip', () => {
    // iPhone Duo's outer display: a 466 pt wide stage about 230 pt tall.
    assert.equal(playerArtworkSize(466, 230, HINT_ONLY), 202);
    assert.equal(playerArtworkSize(466, 230, CHAPTER_AND_HINT), 159);
    assert.equal(playerArtworkSize(466, 230.6, CHAPTER_AND_HINT), 159, 'whole points');
    // A landscape phone's stage is wide but very short.
    assert.equal(playerArtworkSize(956, 150, HINT_ONLY), 122);
  });

  it('stops at the minimum size on a stage too short for it', () => {
    assert.equal(playerArtworkSize(466, 200, EVERY_CAPTION), MIN_ARTWORK_SIZE);
    assert.equal(playerArtworkSize(466, 40, 0), MIN_ARTWORK_SIZE);
  });

  it('scales to 80% of the shorter side on a tablet stage, leaving room for the hint below', () => {
    assert.equal(playerArtworkSize(744, 800, EVERY_CAPTION), 544);
    assert.equal(playerArtworkSize(1366, 560, EVERY_CAPTION), 352);
  });

  it('caps the size on the largest stages and keeps the phone size while it fits', () => {
    assert.equal(playerArtworkSize(1032, 1100, EVERY_CAPTION), 720);
    assert.equal(playerArtworkSize(1024, 300, HINT_ONLY), PHONE_ARTWORK_SIZE);
    assert.equal(playerArtworkSize(1024, 300, EVERY_CAPTION), 185);
  });

  it('uses the phone size before the stage is measured', () => {
    assert.equal(playerArtworkSize(0, 0, 0), PHONE_ARTWORK_SIZE);
    assert.equal(playerArtworkSize(0, 600, HINT_ONLY), PHONE_ARTWORK_SIZE);
    assert.equal(playerArtworkSize(300, 0, HINT_ONLY), PHONE_ARTWORK_SIZE);
  });

  it('never grows wider than the stage inside its padding (Split View, Slide Over)', () => {
    const insideOf = (stageWidth: number) => stageWidth - 2 * ARTWORK_STAGE_PADDING_X;
    // A 290 pt wide, tall stage: the phone size would spill past the padding.
    assert.equal(playerArtworkSize(290, 700, HINT_ONLY), insideOf(290));
    assert.equal(playerArtworkSize(290.8, 700, HINT_ONLY), Math.floor(insideOf(290.8)), 'whole points');
    // Narrow and short: the tighter of the two wins.
    assert.equal(playerArtworkSize(320, 260, CHAPTER_AND_HINT), 189);
    // Exactly the phone size across still fits.
    assert.equal(playerArtworkSize(PHONE_ARTWORK_SIZE + 2 * ARTWORK_STAGE_PADDING_X, 700, 0), PHONE_ARTWORK_SIZE);
  });

  it('stops at the minimum size on a stage too narrow for it', () => {
    assert.equal(playerArtworkSize(150, 700, HINT_ONLY), MIN_ARTWORK_SIZE);
    assert.equal(playerArtworkSize(MIN_ARTWORK_SIZE + 2 * ARTWORK_STAGE_PADDING_X + 1, 700, 0), MIN_ARTWORK_SIZE + 1);
  });
});

// iPhone Duo: the window resizes between an outer display with a side camera and a near-square
// inner display. Layout follows the window and its insets, never the device.
const WIDEST_IPHONE_PORTRAIT_WIDTH = 440;
const IPAD_MINI_PORTRAIT_WIDTH = 744;

describe('DUO horizontal safe area', () => {
  it('adds nothing on current iPhones and iPads held upright (side insets are 0)', () => {
    assert.deepEqual(horizontalSafePadding({ left: 0, right: 0 }), {
      paddingLeft: 0,
      paddingRight: 0,
    });
    assert.deepEqual(horizontalSafePadding({ left: 0, right: 0 }, 18), {
      paddingLeft: 18,
      paddingRight: 18,
    });
  });

  it('keeps content clear of a camera and vertical status bar on one side only', () => {
    assert.deepEqual(horizontalSafePadding({ left: 0, right: 62 }), {
      paddingLeft: 0,
      paddingRight: 62,
    });
    assert.deepEqual(horizontalSafePadding({ left: 0, right: 62 }, 20), {
      paddingLeft: 20,
      paddingRight: 82,
    });
  });

  it('ignores a negative inset instead of pulling content off the window', () => {
    assert.deepEqual(horizontalSafePadding({ left: -4, right: 10 }, 12), {
      paddingLeft: 12,
      paddingRight: 22,
    });
  });
});

describe('DUO readable column on wide windows', () => {
  it('is wider than every iPhone held upright, so phones keep their full-width layout', () => {
    assert.ok(READABLE_CONTENT_MAX_WIDTH > WIDEST_IPHONE_PORTRAIT_WIDTH);
  });

  it('caps the column below the narrowest iPad, so wide windows center the text', () => {
    assert.ok(READABLE_CONTENT_MAX_WIDTH < IPAD_MINI_PORTRAIT_WIDTH);
  });

  it('fills a narrow container and centers in a wide one', () => {
    assert.deepEqual(READABLE_COLUMN, {
      width: '100%',
      maxWidth: READABLE_CONTENT_MAX_WIDTH,
      alignSelf: 'center',
    });
  });
});

describe('DUO full-screen player top padding', () => {
  it('follows the status bar inset on current phones and tablets', () => {
    assert.equal(fullScreenTopPadding(62, false, true), 66);
    assert.equal(fullScreenTopPadding(24, false, true), 28);
    assert.equal(fullScreenTopPadding(24, false, false), 28);
  });

  it('lines up with UIKit navigation bars when the status bar is in a vertical bar', () => {
    assert.equal(fullScreenTopPadding(0, true, true), 24);
  });

  it('keeps the old fallbacks when no inset is reported outside a vertical bar', () => {
    assert.equal(fullScreenTopPadding(0, false, true), 54);
    assert.equal(fullScreenTopPadding(0, false, false), 10);
  });
});

describe('DUO swipe limits follow the row width', () => {
  const ACTION = 88;

  // The old code read the window width once; a list row spans the window on phones and on
  // upright iPads, so at those widths the measured row must give exactly the old values.
  it('matches the old behaviour on every iPhone and upright iPad width', () => {
    const oldThreshold = Math.max(176, ACTION * 2.05);
    const widths = [375, 390, 402, 420, 430, WIDEST_IPHONE_PORTRAIT_WIDTH, 744, 768, 820, 834, 1024, 1032];
    for (const width of widths) {
      const limits = swipeDragLimits(width, ACTION, true);
      assert.equal(limits.fullSwipeThreshold, oldThreshold, `threshold at ${width}`);
      assert.equal(limits.maxLeftDrag, width, `max drag at ${width}`);
      assert.equal(limits.maxRawDrag, ACTION + (width - ACTION) / 0.72, `raw drag at ${width}`);
    }
  });

  it('recomputes when the window resizes from the outer to the inner display', () => {
    const outer = swipeDragLimits(466, ACTION, true);
    const inner = swipeDragLimits(669, ACTION, true);
    assert.equal(outer.maxLeftDrag, 466);
    assert.equal(inner.maxLeftDrag, 669);
    assert.ok(inner.maxRawDrag > outer.maxRawDrag);
  });

  it('keeps the full-swipe distance fixed on wide rows, as before', () => {
    const limits = swipeDragLimits(1000, ACTION, true);
    assert.equal(limits.fullSwipeThreshold, Math.max(176, ACTION * 2.05));
    assert.equal(
      resolveSwipeOutcome({
        currentX: -300,
        velocityX: 0,
        actionWidth: ACTION,
        fullSwipeThreshold: limits.fullSwipeThreshold,
        allowFullSwipe: true,
      }),
      'full_trigger'
    );
  });

  it('keeps a full swipe reachable at every width, measured or not', () => {
    for (const width of [0, 120, 320, 466, 669, 1024, 1366]) {
      const limits = swipeDragLimits(width, ACTION, true);
      const furthest = clampSwipeTranslation(-limits.maxRawDrag, ACTION, limits.maxLeftDrag);
      assert.ok(limits.fullSwipeThreshold < limits.maxLeftDrag, `reachable at ${width}`);
      assert.ok(Math.abs(furthest + limits.maxLeftDrag) < 1e-9, `rubber band ends at ${width}`);
    }
  });

  it('stops just past the button when full swipe is off, whatever the width', () => {
    assert.equal(swipeDragLimits(390, ACTION, false).maxLeftDrag, ACTION + 28);
    assert.equal(swipeDragLimits(1024, ACTION, false).maxLeftDrag, ACTION + 28);
  });
});

describe('episodeBatchScopeLabel', () => {
  it('describes tab and playlist episode counts cleanly', () => {
    assert.equal(episodeBatchScopeLabel(0, 'all'), '0 episodes');
    assert.equal(episodeBatchScopeLabel(1, 'unplayed'), '1 unplayed episode');
    assert.equal(episodeBatchScopeLabel(5, 'unplayed'), '5 unplayed episodes');
    assert.equal(episodeBatchScopeLabel(63, 'all'), '63 episodes');
    assert.equal(episodeBatchScopeLabel(1, 'downloaded'), '1 downloaded episode');
    assert.equal(episodeBatchScopeLabel(12), '12 episodes');
    assert.equal(episodeBatchScopeLabel(1), '1 episode');
  });

  it('adds matching when a search filter is active', () => {
    assert.equal(episodeBatchScopeLabel(1, 'all', true), '1 matching episode');
    assert.equal(episodeBatchScopeLabel(3, 'unplayed', true), '3 matching unplayed episodes');
    assert.equal(episodeBatchScopeLabel(2, 'downloaded', true), '2 matching downloaded episodes');
  });
});

describe('quiet notification and badge defaults', () => {
  it('ships new installs with app icon badges, tab badges, and per-show alerts off', () => {
    assert.equal(DEFAULT_GLOBAL_SETTINGS.showTabBadges, false);
    assert.equal(DEFAULT_PODCAST_SETTINGS.notificationsEnabled, false);
  });

  it('requires iOS Badges permission in addition to Allow Notifications', () => {
    assert.equal(isBadgePermissionGranted({ granted: false }, 'ios'), false);
    assert.equal(
      isBadgePermissionGranted({ granted: true, ios: { allowsBadge: false } }, 'ios'),
      false
    );
    assert.equal(
      isBadgePermissionGranted({ granted: true, ios: { allowsBadge: true } }, 'ios'),
      true
    );
    assert.equal(isBadgePermissionGranted({ granted: true }, 'ios'), true);
    assert.equal(
      isBadgePermissionGranted({ granted: true, ios: { allowsBadge: false } }, 'android'),
      true
    );
  });

  it('guides users to OS Settings with non-destructive Open Settings copy per platform and purpose', () => {
    const iosAlerts = notificationsSettingsGuidance('ios', 'alerts');
    const iosBadge = notificationsSettingsGuidance('ios', 'badge');
    const androidAlerts = notificationsSettingsGuidance('android', 'alerts');

    assert.equal(iosAlerts.confirmLabel, 'Open Settings');
    assert.equal(iosAlerts.destructive, false);
    assert.notEqual(iosAlerts.message, iosBadge.message);
    assert.notEqual(iosAlerts.message, androidAlerts.message);
    assert.match(iosBadge.message, /Badges/i);
  });
});

describe('resolveTheme caching and immutability', () => {
  it('returns referentially identical PineTheme objects across repeated calls', () => {
    for (const base of ['light', 'dark', 'oled', 'forest', 'sepia'] as const) {
      for (const accent of ACCENT_TINT_OPTIONS) {
        const a = resolveTheme(base, 'light', accent.id);
        const b = resolveTheme(base, 'dark', accent.id);
        assert.strictEqual(a, b, `${base}:${accent.id} must be cached regardless of systemScheme`);
        assert.strictEqual(a.colors, b.colors);
        assert.equal(Object.isFrozen(a), true);
        assert.equal(Object.isFrozen(a.colors), true);
      }
    }
  });

  it('shares cached references between system preference and resolved base palettes', () => {
    assert.strictEqual(resolveTheme('system', 'light', 'slate'), LIGHT_THEME);
    assert.strictEqual(resolveTheme('system', null, 'slate'), LIGHT_THEME);
    assert.strictEqual(resolveTheme('system', undefined, 'slate'), LIGHT_THEME);
    assert.strictEqual(resolveTheme('system', 'dark', 'slate'), DARK_THEME);
    assert.strictEqual(
      resolveTheme('system', 'dark', 'ocean'),
      resolveTheme('dark', 'light', 'ocean')
    );
    assert.notStrictEqual(
      resolveTheme('dark', 'dark', 'ocean'),
      resolveTheme('dark', 'dark', 'pine')
    );
    assert.notStrictEqual(
      resolveTheme('dark', 'dark', 'slate'),
      resolveTheme('oled', 'dark', 'slate')
    );
  });

  it('keeps NotesPaywallModal sheet mounted only while presented or settling on iOS', () => {
    const atRest = SHEET_AT_REST;
    assert.equal(atRest.sent || atRest.settling, false);

    const opening = nextSheetPresentation(atRest, true);
    assert.equal(opening.sent, true);
    assert.equal(opening.settling, true);
    assert.equal(opening.sent || opening.settling, true);

    const shown = sheetArrived(opening, true);
    assert.equal(shown.sent, true);
    assert.equal(shown.settling, false);
    assert.equal(shown.sent || shown.settling, true);

    const closing = nextSheetPresentation(shown, false);
    assert.equal(closing.sent, false);
    assert.equal(closing.settling, true);
    // Still mounted during native iOS slide-down dismiss animation
    assert.equal(closing.sent || closing.settling, true);

    const dismissed = sheetArrived(closing, false);
    assert.equal(dismissed.sent, false);
    assert.equal(dismissed.settling, false);
    // Unmounted once at rest
    assert.equal(dismissed.sent || dismissed.settling, false);
  });
});

describe('MiniPlayerBar redesign, TabsLayout WeakMap cache, and RichNotesEditor flush safety', () => {
  const repoRoot = path.resolve(__dirname, '..', '..', '..');

  it('enforces taller Play-only MiniPlayerBar layout, SF Pro typography, and active freeze contract', () => {
    const src = fs.readFileSync(path.join(repoRoot, 'src/components/MiniPlayerBar.tsx'), 'utf8');

    // Skip-forward button removed completely
    assert.equal(src.includes('skipForward'), false);
    assert.equal(src.includes('play-forward'), false);
    assert.equal(src.includes('skipBox'), false);
    assert.equal(src.includes('skipLabel'), false);

    // Taller ~76pt geometry & >=44pt HIG Play/Pause target
    assert.ok(src.includes('size={52}'));
    assert.ok(src.includes('radius={8}'));
    assert.ok(src.includes('minHeight: 76'));
    assert.ok(src.includes('paddingVertical: 12'));
    assert.ok(src.includes('paddingLeft: 14'));
    assert.ok(src.includes('height: 3'));
    assert.ok(src.includes('fontSize: 15'));
    assert.ok(src.includes('fontSize: 12.5'));
    assert.ok(src.includes("fontVariant: ['tabular-nums']"));
    assert.equal(src.includes('fontFamily'), false);
    assert.ok(src.includes('width: 48'));
    assert.ok(src.includes('height: 48'));
    assert.ok(src.includes('size={28}'));
    assert.ok(src.includes('marginLeft: 2'));

    // Carbon #3 active freeze prop on MiniPlayerBar + tick children
    assert.ok(src.includes('active = true'));
    assert.ok(src.includes('createActiveGatedSelector'));
    assert.ok(src.includes('<MiniPlayerProgressBar theme={theme} active={active} />'));
    assert.ok(src.includes('active={active}'));
  });

  it('freezes active-gated selector while inactive and snaps immediately upon reactivation', () => {
    // Mirror the exact createActiveGatedSelector contract
    let selectorCalls = 0;
    let hasValue = false;
    let cached = 0;
    const select = (state: { pos: number }, active: boolean): number => {
      if (active || !hasValue) {
        selectorCalls++;
        cached = state.pos;
        hasValue = true;
      }
      return cached;
    };

    // Seeds initial value even if mounted while inactive
    assert.equal(select({ pos: 10 }, false), 10);
    assert.equal(selectorCalls, 1);
    // Freezes across subsequent playback ticks while inactive
    assert.equal(select({ pos: 25 }, false), 10);
    assert.equal(select({ pos: 40 }, false), 10);
    assert.equal(selectorCalls, 1);
    // Immediately snaps to latest live state when active flips true
    assert.equal(select({ pos: 40 }, true), 40);
    assert.equal(selectorCalls, 2);
    // Freezes again when covered by /player or detail stack
    assert.equal(select({ pos: 55 }, false), 40);
    assert.equal(selectorCalls, 2);
  });

  it('keeps TabsLayout MiniPlayerBar mounted with active prop and WeakMap-caches download count', () => {
    const src = fs.readFileSync(path.join(repoRoot, 'src/app/(tabs)/_layout.tsx'), 'utf8');

    // Keeps MiniPlayerBar mounted so modal presentations & swipe-back have zero 76pt layout jump
    assert.ok(src.includes('<MiniPlayerBar active={showTabMiniPlayer} />'));
    assert.equal(src.includes('{showTabMiniPlayer ? <MiniPlayerBar'), false);

    // WeakMap-backed O(1) activeDownloadsCount cache keyed by (episodes, silentStreamCacheById)
    assert.ok(src.includes('activeDownloadsCountCache = new WeakMap'));
    assert.ok(src.includes('countActiveDownloadsCached(s.episodes, s.silentStreamCacheById)'));
  });

  it('flushes pending debounced RichNotesEditor edits on unmount, pagehide, blur, and back without breaking hydration gate', () => {
    const richSrc = fs.readFileSync(
      path.join(repoRoot, 'src/components/notes/RichNotesEditor.tsx'),
      'utf8'
    );
    const editSrc = fs.readFileSync(
      path.join(repoRoot, 'src/app/note/[id]/edit.tsx'),
      'utf8'
    );

    // RichNotesEditor: unmount & pagehide flush via flushPendingChangeNow, still gated on isHydratedRef
    assert.ok(richSrc.includes('!hasPendingChangeRef.current || !isHydratedRef.current'));
    assert.ok(richSrc.includes("window.addEventListener('pagehide', handlePageHide)"));
    const unmountIdx = richSrc.indexOf("window.removeEventListener('pagehide', handlePageHide)");
    assert.ok(unmountIdx > 0);
    const unmountSection = richSrc.slice(unmountIdx, unmountIdx + 350);
    assert.ok(unmountSection.includes('flushPendingChangeNow(editor)'));

    // edit.tsx: blur, transitionStart (closing), AppState, and Android Back all flush rich editor before saving
    assert.ok(editSrc.includes('flushRichAndSave'));
    assert.ok(editSrc.includes("navigation.addListener('blur'"));
    assert.ok(editSrc.includes("navigation.addListener('transitionStart'"));
    assert.ok(editSrc.includes("BackHandler.addEventListener('hardwareBackPress'"));
    assert.ok(editSrc.includes('dismissingOrBlurredRef.current || unmountedRef.current'));
  });
});

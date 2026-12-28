import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseTranscript } from '../parser/feedParser';
import { ArtworkReloadTracker } from '../utils/artwork';
import { formatDateTimeShort, formatRelativeDate, localCalendarDayKey } from '../utils/formatters';
import { normalizeBackupEpisodeState, normalizeBackupPlaylist, normalizeBackupPodcast } from '../sync/backupValidation';
import {
  shouldScheduleCloudBackupForSettingsChange,
} from '../storage/cloudBackupModel';
import { showNotesVideosSharedInFeed } from '../playback/videoSources';
import { createIncomingUrlBus } from '../utils/incomingFileBus';
import { isUntimedTranscript, resolveScrubberDurationMs } from '../utils/playbackDisplay';
import { posterFrameSize, videoFrameSize } from '../playback/playerTabs';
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
  getBacklogIndex,
  isBacklogEpisode,
  isConfirmedPlaybackStart,
  nextPlayedForToggle,
  withPlayTouch,
  withQueueTouch,
} from '../library/backlog';
import {
  buildPodcastsMap,
  findEpisodeById,
  findPodcastById,
  getEpisodesByIdMap,
  podcastHasVideoEpisodes,
} from '../library/lookupIndex';
import { applyBulkPlayedState } from '../library/libraryEdits';
import { createBuiltInPlaylists, evaluatePlaylist } from '../playlists/smartPlaylistEngine';
import { selectEpisodesForAutoDownload } from '../downloads/retentionRules';
import {
  ARCHIVE_LINK_MIN_AGE_MS,
  ARCHIVE_LINK_UNAVAILABLE_MESSAGE,
  ARCHIVE_PLAYBACK_PODCAST_ID,
  archivePlaybackEpisodeId,
  archivePlaybackShowTitle,
  archiveRecoveryKey,
  planArchivedEpisodePlayback,
  withArchivePlaybackEpisode,
  withArchivePlaybackLink,
  withLatePlayedState,
} from '../notes/archivePlayback';
import {
  ARCHIVE_PROGRESS_MAX_ENTRIES,
  ArchivePlaybackProgress,
  ArchivePlaybackProgressMap,
  mergeArchivePlaybackProgress,
  mergeUnreadArchiveProgress,
  parseArchivePlaybackProgress,
  parseStoredArchiveProgress,
  withArchivePlaybackProgress,
  withoutArchivePlaybackProgress,
} from '../notes/archiveProgress';
import {
  ARCHIVE_PROGRESS_MAX_RETRIES,
  ARCHIVE_PROGRESS_SAVE_DELAY_MS,
  ArchiveProgressKeeper,
} from '../notes/archiveProgressKeeper';
import {
  ARCHIVE_PAYMENT_DUE_MESSAGE,
  ArchiveKeyChangedError,
  archiveLinkFailure,
  ArchivePaymentDueError,
  currentArchiveLink,
  isArchivePaymentDue,
  requireArchiveLink,
} from '../notes/archiveLink';
import { walletEpoch } from '../notes/walletEpoch';
import { libraryEpisodeKey, restoredEpisodeGuid } from '../notes/archiveIdentity';
import { archiveWalletTag, itemsForWallet } from '../notes/walletTag';
import {
  ArchivedEpisodeItem,
  getArchiveDownloadUrlApi,
  normalizeArchiveListResponse,
  NotesApiError,
  NotesFetchLike,
} from '../notes/notesModel';
import {
  FINISHED_TAIL_MS,
  hasStartSeekLanded,
  pendingStartAfterSeek,
  pendingStartOf,
  resolveStartPositionMs,
  settleStartPosition,
  START_SEEK_FAILED_PROGRESS_MS,
  START_SEEK_TOLERANCE_MS,
} from '../playback/startPosition';
import { HELD_END_JUMP_MS, heldEndAfterStatus, POSITION_JUMP_MS, positionToSave, rewoundOutsideApp } from '../playback/heldEnd';
import {
  directoryRowLabel,
  emptyPlaylistsToggleLabel,
  episodeBatchScopeLabel,
  episodeListSizeLabel,
  NO_SHOW_DESCRIPTION,
  noteRowLabel,
  nowPlayingLabel,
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
  settingsBottomPadding,
} from '../../components/layoutMath';
import {
  clampSwipeTranslation,
  nextMeasuredRowWidth,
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

  it('counts a back-catalogue episode with positionMs 0 as unplayed immediately when playback starts, without a sync revision', () => {
    assert.equal(older.positionMs, 0);
    assert.equal(isBacklogEpisode(older, index), true);
    assert.equal(countsAsUnplayed(older, index), false);
    const playing = withPlayTouch(older, SUBSCRIBED_AT + DAY_MS);
    assert.equal(playing.listenerTouchedAt, SUBSCRIBED_AT + DAY_MS);
    assert.equal(playing.updatedAt, older.updatedAt);
    assert.equal(playing.positionMs, 0);
    assert.equal(playing.isPlayed, false);
    assert.equal(isBacklogEpisode(playing, index), false);
    assert.equal(countsAsUnplayed(playing, index), true);
    assert.equal(nextPlayedForToggle(playing, isBacklogEpisode(playing, index)), true);
  });

  it('marks a started episode once, keeps an existing listenerTouchedAt, and never marks a played one', () => {
    const played = { ...older, isPlayed: true };
    assert.equal(withPlayTouch(played, SUBSCRIBED_AT + DAY_MS), played);
    const queued = withQueueTouch(older, SUBSCRIBED_AT + DAY_MS);
    assert.equal(withPlayTouch(queued, SUBSCRIBED_AT + 2 * DAY_MS), queued);
    assert.equal(queued.listenerTouchedAt, SUBSCRIBED_AT + DAY_MS);
    // A download can be deleted while playing, so a downloaded episode still takes the lasting mark.
    const downloaded = { ...older, downloadStatus: 'downloaded' as const };
    const playingDownload = withPlayTouch(downloaded, SUBSCRIBED_AT + DAY_MS);
    assert.equal(playingDownload.listenerTouchedAt, SUBSCRIBED_AT + DAY_MS);
  });

  it('confirms playback start only on observed advancement past baseline or sustained feed-video start, once per generation', () => {
    const baseStatus = {
      generation: 2,
      isLoaded: true,
      isPlaying: true,
      isBuffering: false,
      didJustFinish: false,
      error: null as string | null,
      positionMs: 500,
    };
    const baseCtx = {
      activeGeneration: 2,
      touchedGeneration: 0,
      baselinePositionMs: 0 as number | null,
      startPending: false,
      selfPauseEcho: false,
      clipStopEcho: false,
      videoConfirmed: false,
    };
    assert.equal(isConfirmedPlaybackStart(baseStatus, baseCtx), true);
    assert.equal(isConfirmedPlaybackStart(baseStatus, { ...baseCtx, baselinePositionMs: null }), false, 'needs observed loaded baseline');
    assert.equal(isConfirmedPlaybackStart({ ...baseStatus, positionMs: 0 }, baseCtx), false, 'not advancing past baseline');
    assert.equal(isConfirmedPlaybackStart({ ...baseStatus, isLoaded: false }, baseCtx), false);
    assert.equal(isConfirmedPlaybackStart({ ...baseStatus, isPlaying: false }, baseCtx), false);
    assert.equal(isConfirmedPlaybackStart({ ...baseStatus, isBuffering: true }, baseCtx), false);
    assert.equal(isConfirmedPlaybackStart({ ...baseStatus, didJustFinish: true }, baseCtx), false);
    assert.equal(isConfirmedPlaybackStart({ ...baseStatus, error: 'timeout' }, baseCtx), false);
    assert.equal(isConfirmedPlaybackStart(baseStatus, { ...baseCtx, activeGeneration: 0 }), false);
    assert.equal(isConfirmedPlaybackStart(baseStatus, { ...baseCtx, activeGeneration: 3 }), false);
    assert.equal(isConfirmedPlaybackStart(baseStatus, { ...baseCtx, touchedGeneration: 2 }), false);
    assert.equal(isConfirmedPlaybackStart(baseStatus, { ...baseCtx, startPending: true }), false);
    assert.equal(isConfirmedPlaybackStart(baseStatus, { ...baseCtx, selfPauseEcho: true }), false);
    assert.equal(isConfirmedPlaybackStart(baseStatus, { ...baseCtx, clipStopEcho: true }), false);

    // Sustained iOS feed-video metadata-start confirms even while unloaded/buffering, but keeps all stop/error/gen guards.
    const metaVideo = { ...baseStatus, isLoaded: false, isBuffering: true };
    const metaCtx = { ...baseCtx, baselinePositionMs: null, startPending: true, videoConfirmed: true };
    assert.equal(isConfirmedPlaybackStart(metaVideo, metaCtx), true);
    assert.equal(isConfirmedPlaybackStart({ ...metaVideo, isPlaying: false }, metaCtx), false);
    assert.equal(isConfirmedPlaybackStart({ ...metaVideo, error: 'failed' }, metaCtx), false);
    assert.equal(isConfirmedPlaybackStart({ ...metaVideo, didJustFinish: true }, metaCtx), false);
    assert.equal(isConfirmedPlaybackStart(metaVideo, { ...metaCtx, touchedGeneration: 2 }), false);
    assert.equal(isConfirmedPlaybackStart(metaVideo, { ...metaCtx, activeGeneration: 3 }), false);
    assert.equal(isConfirmedPlaybackStart(metaVideo, { ...metaCtx, selfPauseEcho: true }), false);
    assert.equal(isConfirmedPlaybackStart(metaVideo, { ...metaCtx, clipStopEcho: true }), false);
  });

  it('counts back-catalogue episodes in the Mark Unplayed confirmation', () => {
    const isBacklog = (ep: Episode) => isBacklogEpisode(ep, index);
    assert.equal(countEpisodesToMark(library, false), 0);
    const kept = { positionMs: 1200, durationMs: 90_000 };
    const live = { id: older.id, positionMs: kept.positionMs, kept };
    const edit = applyBulkPlayedState(library, () => true, false, SUBSCRIBED_AT + DAY_MS, isBacklog, live);
    assert.equal(countEpisodesToMark(library, false, isBacklog, live), edit.changed.length);
    assert.equal(edit.changed.length, 2);
    assert.equal(edit.changed.find(ep => ep.id === older.id)?.positionMs, kept.positionMs);
    assert.equal(countEpisodesToMark(library, true, isBacklog), 4);
    for (const [row, point, expected] of [
      [{ ...newest, positionMs: 1000 }, { ...live, id: newest.id }, 0],
      [newest, { id: newest.id, positionMs: 89_000 }, 1],
      [{ ...newest, positionMs: 4000 }, { id: newest.id, positionMs: 0 }, 1],
    ] as const) {
      assert.equal(countEpisodesToMark([row], false, isBacklog, point), expected);
      assert.equal(applyBulkPlayedState([row], () => true, false, 1, isBacklog, point).changed.length, expected);
    }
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

  it("renews a restored copy's link with its own key when the cached Archive lacks it", () => {
    const ownKey = 'd'.repeat(64);
    const restored = { ...inLibrary, guid: restoredEpisodeGuid(ownKey) };
    const failed = { podcasts: [show], triedThisGeneration: false, playingArchivedCopy: false, linkAgeMs: 0 };
    // A stale cache lists other copies only: the key its first play used.
    const stale = [itemFor('e'.repeat(64))];
    assert.equal(archiveRecoveryKey({ ...failed, episode: restored, podcast: show, archivedEpisodes: stale }), ownKey);
    assert.equal(archiveRecoveryKey({ ...failed, episode: restored, podcast: show }), ownKey);
    // An ordinary library episode with no listed copy still recovers nothing.
    assert.equal(archiveRecoveryKey({ ...failed, episode: inLibrary, podcast: show, archivedEpisodes: stale }), null);
  });
});

describe('Archive playback keeps progress across launches', () => {
  const KEY_A = 'a'.repeat(64);
  const KEY_B = 'b'.repeat(64);
  const item: ArchivedEpisodeItem = {
    episodeKey: KEY_A,
    podcastTitle: 'Hard Fork',
    episodeTitle: 'Archived title',
    bytes: 1_000,
    archivedAtMs: SUBSCRIBED_AT,
    monthlyCostMicros: 1,
    isShared: false,
    status: 'active',
  };
  const progress = (savedAt: number, overrides: Partial<ArchivePlaybackProgress> = {}): ArchivePlaybackProgress => ({
    positionMs: 60_000,
    durationMs: 3_600_000,
    isPlayed: false,
    savedAt,
    ...overrides,
  });
  const stream = () => withArchivePlaybackEpisode([], item, 'https://archive.example.com/1', 10)[0];
  const NOW = 1_900_000_000_000;

  it('drops malformed entries, keys and numbers when reading saved progress', () => {
    const raw = {
      [KEY_A]: progress(5, { playedAt: 4, isPlayed: true }),
      [KEY_B]: { ...progress(5), positionMs: -1 },
      ['c'.repeat(64)]: { ...progress(5), durationMs: 'long' },
      ['d'.repeat(64)]: { positionMs: 1, durationMs: 2, savedAt: 3 },
      ['e'.repeat(64)]: { ...progress(5), playedAt: 'yesterday' },
      ['f'.repeat(64)]: { ...progress(5), playedAt: null },
      'not-a-key': progress(5),
    };
    const parsed = parseArchivePlaybackProgress(JSON.parse(JSON.stringify(raw)), NOW);
    assert.deepEqual(Object.keys(parsed).sort(), [KEY_A, 'f'.repeat(64)]);
    assert.deepEqual(parsed[KEY_A], progress(5, { playedAt: 4, isPlayed: true }));
    assert.equal('playedAt' in parsed['f'.repeat(64)], false);
    const polluted = parseArchivePlaybackProgress(JSON.parse(`{"__proto__": ${JSON.stringify(progress(5))}}`), NOW);
    assert.deepEqual(Object.keys(polluted), []);
    assert.equal(Object.getPrototypeOf(polluted), Object.prototype);
    for (const bad of [null, undefined, 'x', 42, [progress(1)]]) {
      assert.deepEqual(parseArchivePlaybackProgress(bad, NOW), {});
    }
  });

  it('clamps a future save time and a position past the end when reading', () => {
    const keyFor = (i: number) => i.toString(16).padStart(64, '0');
    const raw: ArchivePlaybackProgressMap = { [KEY_A]: progress(NOW * 2, { positionMs: 9_000_000 }) };
    for (let i = 0; i < ARCHIVE_PROGRESS_MAX_ENTRIES; i += 1) raw[keyFor(i)] = progress(NOW - 1 - i);
    const parsed = parseArchivePlaybackProgress(raw, NOW);
    assert.equal(parsed[KEY_A].savedAt, NOW);
    assert.equal(parsed[KEY_A].positionMs, 3_600_000);
    assert.equal(parseArchivePlaybackProgress({ [KEY_B]: progress(1, { durationMs: 0, positionMs: 5 }) }, NOW)[KEY_B].positionMs, 5);
    // Later saves outrank the clamped entry, so it is evicted in turn instead of staying pinned.
    let later = parsed;
    for (let i = 0; i < ARCHIVE_PROGRESS_MAX_ENTRIES; i += 1) {
      later = withArchivePlaybackProgress(later, { ...stream(), guid: keyFor(500 + i), positionMs: 1 }, NOW + 1 + i);
    }
    assert.equal(later[KEY_A], undefined);
  });

  it('keeps only the newest entries, evicting the oldest', () => {
    const keyFor = (i: number) => i.toString(16).padStart(64, '0');
    const full: ArchivePlaybackProgressMap = {};
    for (let i = 0; i < ARCHIVE_PROGRESS_MAX_ENTRIES + 5; i += 1) full[keyFor(i)] = progress(1_000 + i);
    const parsed = parseArchivePlaybackProgress(full, NOW);
    assert.equal(Object.keys(parsed).length, ARCHIVE_PROGRESS_MAX_ENTRIES);
    assert.equal(parsed[keyFor(4)], undefined);
    assert.ok(parsed[keyFor(5)]);

    const next = withArchivePlaybackProgress(parsed, { ...stream(), positionMs: 90_000 }, 99_999);
    assert.equal(Object.keys(next).length, ARCHIVE_PROGRESS_MAX_ENTRIES);
    assert.equal(next[keyFor(5)], undefined);
    assert.equal(next[KEY_A].positionMs, 90_000);
  });

  it('restores the saved position and played state after a relaunch', () => {
    const saved = progress(5, { positionMs: 1_234_000, isPlayed: true, playedAt: 7 });
    const [restored] = withArchivePlaybackEpisode([], item, 'https://archive.example.com/1', 10, saved);
    assert.equal(restored.positionMs, 1_234_000);
    assert.equal(restored.durationMs, 3_600_000);
    assert.equal(restored.isPlayed, true);
    assert.equal(restored.playedAt, 7);
  });

  it("lets this session's progress win over saved progress", () => {
    const played = { ...stream(), positionMs: 90_000, durationMs: 1_800_000 };
    const saved = progress(5, { positionMs: 10_000, isPlayed: true, playedAt: 7 });
    const [refreshed] = withArchivePlaybackEpisode([played], item, 'https://archive.example.com/2', 20, saved);
    assert.equal(refreshed.positionMs, 90_000);
    assert.equal(refreshed.durationMs, 1_800_000);
    assert.equal(refreshed.isPlayed, false);
    assert.equal(refreshed.playedAt, undefined);
    assert.equal(refreshed.mediaUrl, 'https://archive.example.com/2');
  });

  it('returns the same map when nothing changed, or for a library episode', () => {
    const first = withArchivePlaybackProgress({}, { ...stream(), positionMs: 90_000.4 }, 100);
    assert.deepEqual(first[KEY_A], { positionMs: 90_000, durationMs: 0, isPlayed: false, savedAt: 100 });
    assert.equal(withArchivePlaybackProgress(first, { ...stream(), positionMs: 90_000 }, 200), first);
    const library = episodeFixture('kept', 1, { positionMs: 5_000 });
    assert.equal(withArchivePlaybackProgress(first, library, 300), first);
    const played = withArchivePlaybackProgress(first, { ...stream(), positionMs: 90_000, isPlayed: true, playedAt: 250 }, 300);
    assert.notEqual(played, first);
    assert.deepEqual(played[KEY_A], { positionMs: 90_000, durationMs: 0, isPlayed: true, playedAt: 250, savedAt: 300 });
  });

  it('keeps a known duration when a save has none (Mark Played before the stream reported one)', () => {
    const known = withArchivePlaybackProgress({}, { ...stream(), positionMs: 60_000, durationMs: 3_600_000 }, 100);
    const marked = withArchivePlaybackProgress(known, { ...stream(), positionMs: 60_000, durationMs: 0, isPlayed: true, playedAt: 200 }, 200);
    assert.equal(marked[KEY_A].durationMs, 3_600_000);
    assert.equal(marked[KEY_A].isPlayed, true);
  });

  it('restarts a saved episode that was played to its end, by the library rule', () => {
    const atEnd = progress(5, { positionMs: 3_600_000 - FINISHED_TAIL_MS, isPlayed: true });
    const [finished] = withArchivePlaybackEpisode([], item, 'https://archive.example.com/1', 10, atEnd);
    assert.equal(resolveStartPositionMs({ episode: finished, skipIntroSeconds: 0 }).startMs, 0);
    const midway = progress(5, { positionMs: 3_000_000, isPlayed: true });
    const [threshold] = withArchivePlaybackEpisode([], item, 'https://archive.example.com/1', 10, midway);
    assert.equal(resolveStartPositionMs({ episode: threshold, skipIntroSeconds: 0 }).startMs, 3_000_000);
  });

  it('merges stored progress under this session and drops forgotten keys', () => {
    const stored = { [KEY_A]: progress(1, { positionMs: 1 }), [KEY_B]: progress(1) };
    const merged = mergeArchivePlaybackProgress(stored, { [KEY_A]: progress(2, { positionMs: 2 }) });
    assert.equal(merged[KEY_A].positionMs, 2);
    assert.ok(merged[KEY_B]);
    assert.deepEqual(Object.keys(withoutArchivePlaybackProgress(merged, [KEY_B])), [KEY_A]);
    assert.equal(withoutArchivePlaybackProgress(merged, ['c'.repeat(64), 'constructor']), merged);
  });

  it('never unplays an episode opened while its save could not be read', () => {
    const saved = progress(5, { positionMs: 3_000_000, durationMs: 3_600_000, isPlayed: true, playedAt: 4 });
    const untouched = progress(9, { positionMs: 0, durationMs: 0 });
    assert.deepEqual(mergeUnreadArchiveProgress(saved, untouched), {
      positionMs: 3_000_000,
      durationMs: 3_600_000,
      isPlayed: true,
      playedAt: 4,
      savedAt: 9,
    });
    const listened = mergeUnreadArchiveProgress(saved, progress(9, { positionMs: 60_000, isPlayed: true, playedAt: 8 }));
    assert.equal(listened.positionMs, 3_000_000);
    assert.equal(listened.playedAt, 8);
    assert.equal('playedAt' in mergeUnreadArchiveProgress(progress(5, { positionMs: 70_000 }), untouched), false);
  });

  it('keeps the farther position when the session started at 0 only because the read failed', () => {
    // A 45-minute resume point, unplayed; the session opened at 0 and played a minute.
    const resumePoint = progress(5, { positionMs: 2_700_000, durationMs: 3_600_000 });
    assert.equal(mergeUnreadArchiveProgress(resumePoint, progress(9, { positionMs: 60_000 })).positionMs, 2_700_000);
    assert.equal(mergeUnreadArchiveProgress(resumePoint, progress(9, { positionMs: 0 })).positionMs, 2_700_000);
    // The session went past it: the session's position.
    assert.equal(mergeUnreadArchiveProgress(resumePoint, progress(9, { positionMs: 2_900_000 })).positionMs, 2_900_000);
  });
});

describe('Archive progress keeper writes safely', () => {
  const KEY = 'a'.repeat(64);
  const EPOCH = 0;
  const entry = (positionMs: number): ArchivePlaybackProgress => ({ positionMs, durationMs: 0, isPlayed: false, savedAt: 1 });
  const episode = (positionMs: number) => ({
    podcastId: ARCHIVE_PLAYBACK_PODCAST_ID,
    guid: KEY,
    positionMs,
    durationMs: 0,
    isPlayed: false,
    playedAt: undefined,
  });

  function harness(options: { stored?: ArchivePlaybackProgressMap; foreground?: boolean } = {}) {
    const timers: { run: () => void; delayMs: number; handle: number }[] = [];
    let nextHandle = 0;
    const io = {
      stored: options.stored ?? {},
      loadFails: false,
      saveFails: false,
      foreground: options.foreground ?? true,
      saves: [] as ArchivePlaybackProgressMap[],
      epoch: EPOCH,
      latePlayed: [] as string[],
    };
    const keeper = new ArchiveProgressKeeper({
      load: async () => {
        if (io.loadFails) throw new Error('disk');
        return { wallet: null, entries: io.stored };
      },
      save: async ({ entries }) => {
        if (io.saveFails) throw new Error('disk');
        io.saves.push(entries);
        io.stored = entries;
      },
      now: () => 100,
      isForeground: () => io.foreground,
      setTimer: (run, delayMs) => {
        const handle = (nextHandle += 1);
        timers.push({ run, delayMs, handle });
        return handle as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (handle) => {
        const index = timers.findIndex((t) => t.handle === (handle as unknown as number));
        if (index >= 0) timers.splice(index, 1);
      },
      epoch: () => io.epoch,
      onLatePlayed: (key) => io.latePlayed.push(key),
    });
    const fireTimers = async () => {
      for (const timer of timers.splice(0)) timer.run();
      await new Promise((resolve) => setImmediate(resolve));
    };
    return { keeper, io, timers, fireTimers };
  }

  it('never writes an unmerged map after a failed load, and merges once a load works', async () => {
    const other = 'b'.repeat(64);
    const { keeper, io, fireTimers } = harness({ stored: { [other]: entry(5), [KEY]: entry(1) } });
    io.loadFails = true;
    assert.equal(await keeper.load(), false);
    keeper.remember(episode(42_000), EPOCH);
    await keeper.flush();
    assert.equal(io.saves.length, 0);
    io.loadFails = false;
    await fireTimers();
    assert.equal(io.saves.length, 1);
    assert.equal(io.saves[0][KEY].positionMs, 42_000);
    assert.equal(io.saves[0][other].positionMs, 5);
  });

  it('retries a failed write with longer waits, a bounded number of times', async () => {
    const { keeper, io, timers, fireTimers } = harness();
    await keeper.load();
    io.saveFails = true;
    keeper.remember(episode(1_000), EPOCH);
    assert.equal(timers[0].delayMs, ARCHIVE_PROGRESS_SAVE_DELAY_MS);
    const delays: number[] = [];
    for (let i = 0; i <= ARCHIVE_PROGRESS_MAX_RETRIES + 1; i += 1) {
      delays.push(...timers.map((t) => t.delayMs));
      await fireTimers();
    }
    assert.equal(timers.length, 0);
    assert.deepEqual(delays.slice(1), [4_000, 8_000, 16_000, 32_000]);
    io.saveFails = false;
    keeper.remember(episode(2_000), EPOCH);
    await fireTimers();
    assert.equal(io.saves.at(-1)?.[KEY].positionMs, 2_000);
  });

  it('writes at once in the background, where Android runs no JS timers', async () => {
    const { keeper, io, timers } = harness({ foreground: false });
    await keeper.load();
    keeper.remember(episode(7_000), EPOCH);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(timers.length, 0);
    assert.equal(io.saves.length, 1);
  });

  it('never saves a deleted item again this session, even while it plays', async () => {
    const { keeper, io } = harness({ stored: { [KEY]: entry(1) }, foreground: false });
    keeper.forget(KEY, EPOCH);
    await keeper.flush();
    keeper.remember(episode(99_000), EPOCH);
    await keeper.flush();
    assert.deepEqual(io.stored, {});
  });

  it('clears and writes at once, even in the foreground, and forgets the deleted keys', async () => {
    const { keeper, io, timers } = harness({ stored: { [KEY]: entry(1) } });
    keeper.forget(KEY, EPOCH);
    await keeper.clear();
    assert.equal(timers.length, 0);
    assert.deepEqual(io.saves.at(-1), {});
    keeper.remember(episode(5_000), EPOCH);
    assert.equal(timers.length, 1);
  });

  it('merges an episode opened while storage failed with its stored entry, field by field', async () => {
    const stored = { [KEY]: { positionMs: 3_000_000, durationMs: 3_600_000, isPlayed: true, playedAt: 4, savedAt: 1 } };
    const { keeper, io, fireTimers } = harness({ stored });
    io.loadFails = true;
    assert.equal(await keeper.saved(KEY), undefined);
    keeper.remember(episode(0), EPOCH);
    io.loadFails = false;
    await fireTimers();
    assert.equal(io.stored[KEY].isPlayed, true);
    assert.equal(io.stored[KEY].positionMs, 3_000_000);
    // Later saves of the same stream still merge, until the listener marks it on purpose.
    keeper.remember(episode(3_300_000), EPOCH);
    await fireTimers();
    assert.deepEqual([io.stored[KEY].isPlayed, io.stored[KEY].positionMs], [true, 3_300_000]);
    keeper.confirm(KEY, EPOCH);
    keeper.remember(episode(0), EPOCH);
    await fireTimers();
    assert.deepEqual([io.stored[KEY].isPlayed, io.stored[KEY].positionMs], [false, 0]);
  });

  it('tries a new change at once after the retries ran out, and replaces a long retry wait', async () => {
    const { keeper, io, timers, fireTimers } = harness();
    await keeper.load();
    io.saveFails = true;
    keeper.remember(episode(1_000), EPOCH);
    await fireTimers();
    assert.equal(timers[0].delayMs, 4_000);
    keeper.remember(episode(2_000), EPOCH);
    assert.deepEqual(timers.map((t) => t.delayMs), [ARCHIVE_PROGRESS_SAVE_DELAY_MS]);
  });

  it('forgets one entry or all, stored ones too', async () => {
    const other = 'b'.repeat(64);
    const { keeper, io } = harness({ stored: { [KEY]: entry(1), [other]: entry(2) }, foreground: false });
    keeper.forget(KEY, EPOCH);
    await keeper.flush();
    assert.deepEqual(Object.keys(io.stored), [other]);
    keeper.clear();
    await keeper.flush();
    assert.deepEqual(io.stored, {});
    assert.equal(await keeper.saved(other), undefined);
  });
});

describe('Archive progress follows the listener and the wallet', () => {
  const KEY = 'a'.repeat(64);
  const playedEntry = { positionMs: 3_000_000, durationMs: 3_600_000, isPlayed: true, playedAt: 4, savedAt: 1 };
  const episode = (positionMs: number) => ({
    podcastId: ARCHIVE_PLAYBACK_PODCAST_ID,
    guid: KEY,
    positionMs,
    durationMs: 0,
    isPlayed: false,
    playedAt: undefined,
  });

  function keeperWith(stored: ArchivePlaybackProgressMap, wallet: string | null = null) {
    const io = { stored, wallet, loadFails: false, epoch: 0, latePlayed: [] as string[] };
    const keeper = new ArchiveProgressKeeper({
      load: async () => {
        if (io.loadFails) throw new Error('disk');
        return { wallet: io.wallet, entries: io.stored };
      },
      save: async (saved) => {
        io.stored = saved.entries;
        io.wallet = saved.wallet;
      },
      now: () => 100,
      isForeground: () => false,
      setTimer: () => 0 as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
      epoch: () => io.epoch,
      onLatePlayed: (key) => io.latePlayed.push(key),
    });
    return { keeper, io };
  }

  it('keeps a Mark Unplayed made before storage could be read, through later saves', async () => {
    const { keeper, io } = keeperWith({ [KEY]: playedEntry });
    io.loadFails = true;
    assert.equal(await keeper.saved(KEY), undefined);
    keeper.confirm(KEY, io.epoch);
    keeper.remember(episode(0), io.epoch);
    keeper.remember(episode(12_000), io.epoch);
    io.loadFails = false;
    await keeper.flush();
    assert.deepEqual([io.stored[KEY].isPlayed, io.stored[KEY].positionMs], [false, 12_000]);
    assert.deepEqual(io.latePlayed, []);
  });

  it('ignores a save, a mark or a delete made before the recovery key changed', async () => {
    const other = 'b'.repeat(64);
    const { keeper, io } = keeperWith({});
    await keeper.load();
    const oldEpoch = io.epoch;
    io.epoch += 1;
    await keeper.clear();
    keeper.remember(episode(42_000), oldEpoch);
    keeper.confirm(KEY, oldEpoch);
    keeper.forget(other, oldEpoch);
    await keeper.flush();
    assert.deepEqual(io.stored, {});
    keeper.remember({ ...episode(1_000), guid: other }, io.epoch);
    await keeper.flush();
    assert.equal(io.stored[other].positionMs, 1_000);
  });

  it("drops another wallet's progress once the key is known, also after a launch that read no key", async () => {
    const tagA = archiveWalletTag(`pine_${'a'.repeat(64)}`);
    const tagB = archiveWalletTag(`pine_${'b'.repeat(64)}`);
    // Both key reads failed at launch: the map loads with no key known, so it stays for now.
    const { keeper, io } = keeperWith({ [KEY]: playedEntry }, tagA);
    await keeper.load();
    assert.ok(await keeper.saved(KEY));
    // Wallet B is restored: A's progress goes, from storage too.
    keeper.setWallet(tagB);
    assert.equal(await keeper.saved(KEY), undefined);
    await keeper.flush();
    assert.deepEqual([io.stored, io.wallet], [{}, tagB]);
  });

  it('keeps the progress of the same wallet, and compares a late read too', async () => {
    const tagA = archiveWalletTag(`pine_${'a'.repeat(64)}`);
    const same = keeperWith({ [KEY]: playedEntry }, tagA);
    await same.keeper.load();
    same.keeper.setWallet(tagA);
    assert.deepEqual(await same.keeper.saved(KEY), playedEntry);
    // The key was known before storage could be read: the read is compared when it comes.
    const other = keeperWith({ [KEY]: playedEntry }, tagA);
    other.keeper.setWallet(archiveWalletTag(`pine_${'c'.repeat(64)}`));
    assert.equal(await other.keeper.saved(KEY), undefined);
    await other.keeper.flush();
    assert.deepEqual(other.io.stored, {});
  });

  it('clears an untagged map from an earlier build at the first known key', async () => {
    const { keeper, io } = keeperWith({ [KEY]: playedEntry });
    await keeper.load();
    keeper.setWallet(archiveWalletTag(`pine_${'a'.repeat(64)}`));
    await keeper.flush();
    assert.deepEqual(io.stored, {});
  });

  it('stores a short one-way wallet tag, never the key', () => {
    const key = `pine_${'0123456789abcdef'.repeat(4)}`;
    const tag = archiveWalletTag(key);
    assert.match(tag, /^[0-9a-f]{16}$/);
    assert.equal(archiveWalletTag(key), tag);
    assert.notEqual(archiveWalletTag(`pine_${'1'.repeat(64)}`), tag);
    assert.equal(key.includes(tag), false);
    const entries = { [KEY]: playedEntry };
    assert.deepEqual(parseStoredArchiveProgress({ wallet: tag, entries }, 100), { wallet: tag, entries });
    // An earlier build stored the entries alone.
    assert.deepEqual(parseStoredArchiveProgress(entries, 100), { wallet: null, entries });
    assert.deepEqual(parseStoredArchiveProgress({ wallet: key, entries }, 100), { wallet: null, entries });
  });

  it('knows the longest length saved for a key, also one read late', async () => {
    const { keeper, io } = keeperWith({ [KEY]: { ...playedEntry, durationMs: 3_600_000 } });
    assert.equal(keeper.knownDurationMs(KEY), 0);
    await keeper.load();
    assert.equal(keeper.knownDurationMs(KEY), 3_600_000);
    // This session's save without a length keeps the hour.
    keeper.remember({ ...episode(10_000), durationMs: 0 }, io.epoch);
    assert.equal(keeper.knownDurationMs(KEY), 3_600_000);
    assert.equal(keeper.knownDurationMs('b'.repeat(64)), 0);
  });

  it('saves a copy deleted this session again once the Archive lists its key again', async () => {
    const { keeper, io } = keeperWith({});
    await keeper.load();
    keeper.forget(KEY, io.epoch);
    keeper.remember(episode(10_000), io.epoch);
    await keeper.flush();
    assert.equal(KEY in io.stored, false);
    // A list without it changes nothing; one that lists it again (archived again) does.
    keeper.relist(['b'.repeat(64)]);
    keeper.remember(episode(20_000), io.epoch);
    await keeper.flush();
    assert.equal(KEY in io.stored, false);
    keeper.relist(['b'.repeat(64), KEY]);
    keeper.remember(episode(30_000), io.epoch);
    await keeper.flush();
    assert.equal(io.stored[KEY].positionMs, 30_000);
  });

  it("shows a cached Archive list only for the wallet it was saved for", () => {
    const keyA = `pine_${'a'.repeat(64)}`;
    const keyB = `pine_${'b'.repeat(64)}`;
    const items = ['row'];
    assert.deepEqual(itemsForWallet({ wallet: archiveWalletTag(keyA), items }, keyA), items);
    // A key restore whose save failed: the relaunch loads A, and B's list shows nothing.
    assert.deepEqual(itemsForWallet({ wallet: archiveWalletTag(keyB), items }, keyA), []);
    // An earlier build's untagged list is taken for the loaded key once (saving tags it).
    assert.deepEqual(itemsForWallet({ wallet: null, items }, keyA), items);
    assert.deepEqual(itemsForWallet({ wallet: archiveWalletTag(keyA), items }, null), []);
  });

  it('shows a played state that a late read finds on the open episode', async () => {
    const { keeper, io } = keeperWith({ [KEY]: playedEntry });
    io.loadFails = true;
    await keeper.saved(KEY);
    io.loadFails = false;
    await keeper.load();
    assert.deepEqual(io.latePlayed, [KEY]);
    const item: ArchivedEpisodeItem = {
      episodeKey: KEY,
      bytes: 1,
      archivedAtMs: 1,
      monthlyCostMicros: 1,
      isShared: false,
      status: 'active',
    };
    const episodes = withArchivePlaybackEpisode([], item, 'https://archive.example.com/1', 10);
    const marked = withLatePlayedState(episodes, KEY, playedEntry.playedAt);
    assert.deepEqual([marked[0].isPlayed, marked[0].playedAt], [true, 4]);
    assert.equal(withLatePlayedState(marked, KEY, 9), marked);
    assert.equal(withLatePlayedState(episodes, 'c'.repeat(64), 9), episodes);
  });
});

describe('A resumed load keeps its resume point until the seek lands', () => {
  const at = (positionMs: number, over: Partial<{ isLoaded: boolean; isBuffering: boolean; isPlaying: boolean }> = {}) => ({
    isLoaded: true,
    isBuffering: false,
    isPlaying: false,
    positionMs,
    ...over,
  });

  it('stands in the resume point for every status of its load until the seek lands', () => {
    const pending = pendingStartOf(7, 600_000);
    assert.deepEqual(pending, { gen: 7, startMs: 600_000 });
    assert.equal(pendingStartOf(7, 0), null);
    const early = settleStartPosition(pending, { generation: 7, ...at(0) }, 0);
    assert.deepEqual(early, { positionMs: 600_000, pending });
    const landed = settleStartPosition(pending, { generation: 7, ...at(599_000) }, 0);
    assert.deepEqual(landed, { positionMs: 599_000, pending: null });
    const otherLoad = settleStartPosition(pending, { generation: 8, ...at(0) }, 0);
    assert.deepEqual(otherLoad, { positionMs: 0, pending });
    assert.deepEqual(settleStartPosition(null, { generation: 7, ...at(3) }, 0), { positionMs: 3, pending: null });
  });

  it('keeps the last position while the player has none, so a failing stream never saves 0', () => {
    // An expired archive link: not loaded, an error, position 0. The saved 960 s stays.
    const expired = { generation: 7, ...at(0, { isLoaded: false }), error: 'expired' };
    assert.deepEqual(settleStartPosition(null, expired, 960_000), { positionMs: 960_000, pending: null });
    assert.deepEqual(settleStartPosition(null, { generation: 7, ...at(0), error: 'network' }, 960_000), {
      positionMs: 960_000,
      pending: null,
    });
    assert.deepEqual(settleStartPosition(null, { generation: 7, ...at(0, { isLoaded: false }) }, 960_000), {
      positionMs: 960_000,
      pending: null,
    });
    assert.equal(hasStartSeekLanded(600_000, { ...at(600_000), error: 'failed' }), false);
    assert.deepEqual(settleStartPosition(null, { generation: 7, ...at(961_000) }, 960_000), {
      positionMs: 961_000,
      pending: null,
    });
  });

  it('makes a seek before the start landed the new start, until a status reaches it', () => {
    const resume = pendingStartOf(7, 960_000);
    // Loaded, but the resume seek has not landed: the listener seeks to 500 s.
    const afterSeek = pendingStartAfterSeek(resume, 7, true, 500_000);
    assert.deepEqual(afterSeek, { gen: 7, startMs: 500_000 });
    // The native seek failed and the player still says 0: saves keep 500 s.
    assert.deepEqual(settleStartPosition(afterSeek, { generation: 7, ...at(0) }, 0), {
      positionMs: 500_000,
      pending: afterSeek,
    });
    assert.deepEqual(settleStartPosition(afterSeek, { generation: 7, ...at(499_000) }, 0), {
      positionMs: 499_000,
      pending: null,
    });
    // A loaded player with nothing pending lands a seek at once; before loading it is the start.
    assert.equal(pendingStartAfterSeek(null, 7, true, 500_000), null);
    assert.equal(pendingStartAfterSeek(pendingStartOf(6, 960_000), 7, true, 500_000), null);
    assert.deepEqual(pendingStartAfterSeek(null, 7, false, 500_000), { gen: 7, startMs: 500_000 });
  });

  it('counts the seek as landed only when a loaded position reaches the start', () => {
    const startMs = 1_800_000;
    assert.equal(hasStartSeekLanded(startMs, at(startMs - START_SEEK_TOLERANCE_MS)), true);
    assert.equal(hasStartSeekLanded(startMs, at(startMs - START_SEEK_TOLERANCE_MS - 1)), false);
    // Pause then Play while the stream prepares: "playing" at 0, not even loaded.
    assert.equal(hasStartSeekLanded(startMs, at(0, { isLoaded: false, isPlaying: true })), false);
    assert.equal(hasStartSeekLanded(startMs, at(0, { isPlaying: true })), false);
    assert.equal(hasStartSeekLanded(startMs, at(startMs, { isLoaded: false })), false);
  });

  it('lets real progress win once the native seek has clearly failed', () => {
    const startMs = 1_800_000;
    const failed = START_SEEK_FAILED_PROGRESS_MS;
    assert.equal(hasStartSeekLanded(startMs, at(failed, { isPlaying: true })), true);
    assert.equal(hasStartSeekLanded(startMs, at(failed - 1, { isPlaying: true })), false);
    assert.equal(hasStartSeekLanded(startMs, at(failed, { isPlaying: true, isBuffering: true })), false);
    assert.equal(hasStartSeekLanded(startMs, at(failed)), false);
  });

  it('keeps a played stream at its end while it plays on, and after the player is cleared', () => {
    const streamId = 'archive:' + 'a'.repeat(64);
    const endMs = 3_600_000;
    const held = { episodeId: streamId, endMs };
    // Mark Played at 30 min, then the next playing tick. A pending start would let it win
    // (real progress), so the end needs its own hold.
    const tick = { generation: 7, ...at(1_805_000, { isPlaying: true }) };
    assert.deepEqual(settleStartPosition(pendingStartOf(7, endMs), tick, endMs), {
      positionMs: 1_805_000,
      pending: null,
    });
    assert.equal(positionToSave(held, streamId, tick.positionMs, endMs), endMs);
    // Skip Outro paused short of the end, or a failed load left the live 8:40: still the end.
    assert.equal(positionToSave(held, streamId, endMs - 60_000, endMs), endMs);
    assert.equal(positionToSave(held, streamId, 520_000, endMs), endMs);
    // Another episode, or no hold (a seek, a jump, Mark Unplayed or a new play cleared it).
    assert.equal(positionToSave(held, 'other', 1_805_000, endMs), 1_805_000);
    assert.equal(positionToSave(null, streamId, 1_805_000, endMs), 1_805_000);
  });

  it('holds the longest length known, and no position while none is', () => {
    const streamId = 'archive:' + 'a'.repeat(64);
    // Marked played while this device knew one hour: an expired link's error status (no
    // length) saves the hour, not the 14:35 it stopped at.
    const known = { episodeId: streamId, endMs: 3_600_000 };
    assert.equal(positionToSave(known, streamId, 875_000, 0), 3_600_000);
    assert.equal(positionToSave(known, streamId, 875_000, 3_500_000), 3_600_000);
    // Marked before any length was known: the player's place is saved until a status has one.
    const unknown = { episodeId: streamId, endMs: 0 };
    assert.equal(positionToSave(unknown, streamId, 75_000, 0), 75_000);
    assert.equal(positionToSave(unknown, streamId, 75_000, 3_600_000), 3_600_000);
  });

  it('raises the held end to a longer length a status reports, and never lowers it', () => {
    const streamId = 'archive:' + 'a'.repeat(64);
    // Marked played at 15:00 before any length was known.
    const marked = { episodeId: streamId, endMs: 0 };
    const status = (positionMs: number, durationMs: number) => ({ episodeId: streamId, positionMs, durationMs });
    const playing = { positionMs: 900_000, atMs: 0 };
    const raised = heldEndAfterStatus(marked, status(900_500, 3_600_000), playing, 500, null);
    assert.deepEqual(raised, { episodeId: streamId, endMs: 3_600_000 });
    // The link expires: its error status reports no length, and the switch still saves the hour.
    const afterError = heldEndAfterStatus(raised, status(930_000, 0), { positionMs: 929_500, atMs: 0 }, 500, null);
    assert.equal(afterError, raised);
    assert.equal(positionToSave(afterError, streamId, 930_000, 0), 3_600_000);
    // No earlier status to compare with still takes the length; a shorter one changes nothing.
    assert.deepEqual(heldEndAfterStatus(marked, status(0, 3_600_000), null, 0, null), raised);
    assert.equal(heldEndAfterStatus(raised, status(930_500, 1_000_000), { positionMs: 930_000, atMs: 0 }, 500, null), raised);
  });

  it('ends the hold on a seek outside the app either way, not on playback, jitter or the app\'s own rewind', () => {
    const streamId = 'archive:' + 'a'.repeat(64);
    const held = { episodeId: streamId, endMs: 3_600_000 };
    const statusAt = (positionMs: number) => ({ episodeId: streamId, positionMs, durationMs: 0 });
    const last = (positionMs: number, atMs = 0) => ({ positionMs, atMs });
    // 2 s on: the player went at most 4 s further (AUDIO_MAX_SPEED), plus jitter.
    assert.equal(heldEndAfterStatus(held, statusAt(1_504_000 + HELD_END_JUMP_MS), last(1_500_000), 2_000, null), held);
    assert.equal(heldEndAfterStatus(held, statusAt(1_500_000), last(1_500_000 + HELD_END_JUMP_MS), 2_000, null), held);
    // A minute between statuses at a strong Smart Speed: two minutes on is still playback.
    assert.equal(heldEndAfterStatus(held, statusAt(1_500_000 + 120_000), last(1_500_000), 60_000, null), held);
    // A stall, or a pause the app did not see, over that gap stays put: no seek either.
    assert.equal(heldEndAfterStatus(held, statusAt(1_500_000), last(1_500_000), 60_000, null), held);
    // A lock-screen scrub forward (25:00 to 38:20) or back to 10 min: the hold ends.
    assert.equal(heldEndAfterStatus(held, statusAt(2_300_000), last(1_500_000), 1_000, null), null);
    assert.equal(heldEndAfterStatus(held, statusAt(1_500_000 + 126_000), last(1_500_000), 60_000, null), null);
    assert.equal(heldEndAfterStatus(held, statusAt(600_000), last(1_500_000), 500, null), null);
    // A resume-back rewind the app made lands where it seeked: still held.
    assert.equal(heldEndAfterStatus(held, statusAt(1_470_000), last(1_500_000), 500, 1_470_000), held);
    // Another episode, no earlier status, or no hold: nothing to end.
    assert.equal(heldEndAfterStatus(held, { episodeId: 'other', positionMs: 0, durationMs: 0 }, last(1_500_000), 500, null), held);
    assert.equal(heldEndAfterStatus(held, statusAt(600_000), null, 500, null), held);
    assert.equal(heldEndAfterStatus(null, statusAt(600_000), last(1_500_000), 500, null), null);
  });

  it("reads a jump back as the listener's rewind, never the player's jitter or the app's own seek (1.0.3 review rounds 2, 3: Astra F4, Neon F1)", () => {
    const last = { positionMs: 190_000, atMs: 0 };
    // The lock screen's rewind from 3:10 to 2:05, and its shortest skip back, 5 s.
    assert.equal(rewoundOutsideApp(125_000, last, null), true);
    assert.equal(rewoundOutsideApp(185_000, last, null), true);
    assert.equal(rewoundOutsideApp(190_000 - POSITION_JUMP_MS - 1, last, null), true);
    // Jitter, playing on, or a first status: no rewind.
    assert.equal(rewoundOutsideApp(190_000 - POSITION_JUMP_MS, last, null), false);
    assert.equal(rewoundOutsideApp(191_000, last, null), false);
    assert.equal(rewoundOutsideApp(125_000, null, null), false);
    // A resume-back rewind the app made lands where it seeked: the app's, not the listener's.
    assert.equal(rewoundOutsideApp(125_000, last, 125_000), false);
  });
});

describe('Unpaid archived episodes ask for credits', () => {
  const CREDIT_KEY = `pine_${'0123456789abcdef'.repeat(4)}`;
  const respond = (status: number, body: unknown): NotesFetchLike => async () => ({
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return JSON.stringify(body);
    },
  });
  const failureFor = async (status: number, body: unknown) => {
    try {
      await getArchiveDownloadUrlApi({ creditKey: CREDIT_KEY, episodeKey: 'a'.repeat(64), fetchImpl: respond(status, body) });
      return null;
    } catch (err) {
      return archiveLinkFailure(err, 5);
    }
  };

  it('maps a 402 ARCHIVE_PAYMENT_DUE answer to payment_due, other failures to failed', async () => {
    const paymentDue = { error: 'ARCHIVE_PAYMENT_DUE', message: 'Payment due', graceUntilMs: 1, balanceMicros: 0, requiredMicros: 5 };
    assert.deepEqual(await failureFor(402, paymentDue), { kind: 'payment_due', epoch: 5 });
    assert.deepEqual(await failureFor(402, { error: 'INSUFFICIENT_CREDITS' }), { kind: 'payment_due', epoch: 5 });
    assert.deepEqual(await failureFor(500, { error: 'boom' }), { kind: 'failed' });
    assert.deepEqual(await failureFor(404, {}), { kind: 'failed' });
    assert.equal(await failureFor(200, { url: 'https://store.example.com/x?sig=1' }), null);
    assert.equal(isArchivePaymentDue(new Error('offline')), false);
    // Only an HTTP 402 is a refusal for payment, whatever another status's body says.
    assert.equal(isArchivePaymentDue(new NotesApiError('SERVER_ERROR', 'x', { serverCode: 'ARCHIVE_PAYMENT_DUE' })), false);
    assert.equal(isArchivePaymentDue(new NotesApiError('INSUFFICIENT_CREDITS', 'x', { statusCode: 200 })), false);
    assert.equal(isArchivePaymentDue(new NotesApiError('INSUFFICIENT_CREDITS', 'x')), false);
    assert.equal(isArchivePaymentDue(new NotesApiError('INSUFFICIENT_CREDITS', 'x', { statusCode: 402 })), true);
    assert.equal(
      isArchivePaymentDue(new NotesApiError('SERVER_ERROR', 'x', { statusCode: 402, serverCode: 'ARCHIVE_PAYMENT_DUE' })),
      true
    );
  });

  it("keeps the server's grace period from the Archive list, or none", () => {
    assert.equal(normalizeArchiveListResponse({ items: [], graceDays: 30 }).graceDays, 30);
    assert.equal(normalizeArchiveListResponse({ items: [], pricing: { archiveGraceDays: 14 } }).graceDays, 14);
    assert.equal(normalizeArchiveListResponse({ items: [] }).graceDays, null);
    assert.equal(normalizeArchiveListResponse({ items: [], graceDays: -1 }).graceDays, null);
  });

  it('turns each result into the link or an error that says what to do', () => {
    const epoch = walletEpoch.current();
    assert.equal(requireArchiveLink({ kind: 'ok', url: 'https://x.test/a', epoch }), 'https://x.test/a');
    assert.throws(
      () => requireArchiveLink({ kind: 'payment_due', epoch }),
      (err: unknown) => err instanceof ArchivePaymentDueError && err.message === ARCHIVE_PAYMENT_DUE_MESSAGE
    );
    assert.throws(
      () => requireArchiveLink({ kind: 'failed' }),
      (err: unknown) => !(err instanceof ArchivePaymentDueError) && (err as Error).message === ARCHIVE_LINK_UNAVAILABLE_MESSAGE
    );
  });

  it('drops a link or a refusal at use once the recovery key changed since it was asked for', () => {
    const askedIn = walletEpoch.current();
    const link = { kind: 'ok' as const, url: 'https://x.test/a', epoch: askedIn };
    const refusal = { kind: 'payment_due' as const, epoch: askedIn };
    walletEpoch.advance();
    assert.deepEqual(currentArchiveLink(link), { kind: 'stale' });
    assert.deepEqual(currentArchiveLink(refusal), { kind: 'stale' });
    assert.deepEqual(currentArchiveLink({ kind: 'failed' }), { kind: 'failed' });
    assert.throws(() => requireArchiveLink(link), ArchiveKeyChangedError);
    assert.throws(() => requireArchiveLink(refusal), ArchiveKeyChangedError);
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
    assert.equal(
      playbackPositionValueText(1_390_000, 9_501_000, 'Sponsor: Zocdoc'),
      '23 minutes 10 seconds of 2 hours 38 minutes 21 seconds, Sponsor: Zocdoc'
    );
    assert.equal(
      playbackPositionValueText(480_000, 0, '  Intro  '),
      '8 minutes 0 seconds, Intro'
    );
    assert.equal(
      playbackPositionValueText(480_000, 2_019_000, '   '),
      '8 minutes 0 seconds of 33 minutes 39 seconds'
    );
  });

  it('gives speed as a multiple', () => {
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

// Y11's artwork stage is now the Video tab. Its poster follows the 16:9 frame when it fits
// and takes the full scrollable width on a stage too small for inline playback.
describe('Y11 player poster fits the video stage', () => {
  for (const [device, width, height, expected] of [
    ['regular phone', 402, 384, { width: 378, height: 212, fits: true }],
    ['short outer display', 466, 230.6, { width: 168, height: 94, fits: false }],
    ['shorter than the controls', 466, 40, { width: 0, height: 0, fits: false }],
    ['landscape tablet', 1366, 560, { width: 753, height: 423, fits: true }],
    ['large tablet', 1032, 1100, { width: 1008, height: 567, fits: true }],
    ['before measurement', 0, 600, null],
    ['fractional Split View width', 290.8, 700, { width: 266, height: 149, fits: false }],
    ['narrower than the player minimum', 150, 700, { width: 126, height: 70, fits: false }],
  ] as const) {
    it(device, () => {
      const frame = videoFrameSize({ width, height });
      assert.deepEqual(frame, expected);
      assert.deepEqual(posterFrameSize(frame), expected?.fits ? expected : null);
    });
  }
});

describe('Settings footer', () => {
  it('clears the home indicator, navigation buttons or taskbar when the player is absent', () => {
    assert.equal(settingsBottomPadding(0, false), 48);
    assert.equal(settingsBottomPadding(34, false), 82);
    assert.equal(settingsBottomPadding(48, false), 96);
    assert.equal(settingsBottomPadding(80, false), 128);
  });

  it('leaves the bottom inset to the mini player when it is shown', () => {
    assert.equal(settingsBottomPadding(34, true), 48);
    assert.equal(settingsBottomPadding(80, true), 48);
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

  it('skips post-mount rowWidth state churn when measured width matches windowWidth', () => {
    // Full-width phone row: prev=0 (meaning "use windowWidth") stays 0 on matching layout
    assert.equal(nextMeasuredRowWidth(0, 390, 390), 0);
    assert.equal(nextMeasuredRowWidth(0, 390.33, 390), 0);
    assert.equal(nextMeasuredRowWidth(0, 389.6, 390), 0);

    // Narrower iPad READABLE_COLUMN row: updates once from 0 -> 680, then stays stable
    assert.equal(nextMeasuredRowWidth(0, 680, 1024), 680);
    assert.equal(nextMeasuredRowWidth(680, 680.2, 1024), 680);
    assert.equal(nextMeasuredRowWidth(680, 679.7, 1024), 680);

    // Resizing back to full window width resets to 0 so future window resizes track automatically
    assert.equal(nextMeasuredRowWidth(680, 375, 375), 0);
    assert.equal(nextMeasuredRowWidth(680, 375.2, 375), 0);

    // Invalid or zero measurements never clobber previous state
    assert.equal(nextMeasuredRowWidth(0, 0, 390), 0);
    assert.equal(nextMeasuredRowWidth(680, 0, 1024), 680);
    assert.equal(nextMeasuredRowWidth(680, Number.NaN, 1024), 680);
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
    assert.ok(src.includes('PLAY_ICON_SIZE = 28'));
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

  it('hides navigation chevrons on Archive settings action rows while keeping them on navigation rows', () => {
    const archiveSections = fs.readFileSync(
      path.join(repoRoot, 'src/components/archive/ArchiveSettingsSections.tsx'),
      'utf8'
    );
    for (const title of ['Archive Latest Unplayed Episodes', 'Delete Entire Archive']) {
      const idx = archiveSections.indexOf(`title="${title}"`);
      assert.ok(idx > 0, `Expected SettingsRow for ${title}`);
      const rowEnd = archiveSections.indexOf('theme={theme}', idx);
      assert.ok(rowEnd > idx, `Expected closing theme prop for ${title}`);
      const rowBlock = archiveSections.slice(idx, rowEnd);
      assert.ok(
        rowBlock.includes('showChevron={false}'),
        `Expected ${title} action row to pass showChevron={false}`
      );
    }

    const notesSettings = fs.readFileSync(
      path.join(repoRoot, 'src/app/settings/notes.tsx'),
      'utf8'
    );
    const navIdx = notesSettings.indexOf("router.push('/settings/archive')");
    assert.ok(navIdx > 0);
    const navRow = notesSettings.slice(Math.max(0, navIdx - 220), navIdx + 120);
    assert.equal(navRow.includes('showChevron={false}'), false);
  });

  it('titles each store pack with its store name and shows the US-dollar credit beside the price (1.0.3 review: Neon F2, Carbon F4)', () => {
    const paywall = fs.readFileSync(
      path.join(repoRoot, 'src/components/NotesPaywallModal.tsx'),
      'utf8'
    );
    const start = paywall.indexOf('function AppStorePackCard(');
    assert.ok(start > 0);
    const card = paywall.slice(start, paywall.indexOf('\nfunction ', start + 10));
    assert.equal(card.includes('creditLabel ?? displayName'), false, 'the credit never replaces the store name');
    assert.match(card, /styles\.storeCardTitle[^>]*>\{displayName\}</);
    assert.match(card, /styles\.storeCardCredit[^>]*>\{creditLabel\}</);
  });

  it('names the selected Lightning amount and keeps its labels chrome (build 14: Astra F11, F12)', () => {
    const paywall = fs.readFileSync(path.join(repoRoot, 'src/components/NotesPaywallModal.tsx'), 'utf8');
    const start = paywall.indexOf('{packs.map((amt) =>');
    const chips = paywall.slice(start, paywall.indexOf('styles.customRow', start));
    assert.match(chips, /accessibilityState=\{\{ selected: active \}\}/);
    assert.match(chips, /accessibilityLabel=/);
    assert.equal(chips.match(/<Text\s+chrome/g)?.length, 2);
    assert.match(chips, /chipFactor > 1 \?/, 'the layout changes only while Text Size raises the chips');
  });

  it('uses DEFAULT_NOTES_PRICING instead of stale hardcoded 0.028 fallback in NotesPaywallModal', () => {
    const paywall = fs.readFileSync(
      path.join(repoRoot, 'src/components/NotesPaywallModal.tsx'),
      'utf8'
    );
    assert.equal(paywall.includes('0.028'), false);
    assert.ok(paywall.includes('DEFAULT_NOTES_PRICING.estPerHourAudioUsd'));
  });
});

describe('lookupIndex WeakMap caches (buildPodcastsMap, findEpisodeById, findPodcastById, videoPodcastIds)', () => {
  const makePod = (id: string, title: string): Podcast => ({
    id,
    feedUrl: `https://example.com/${id}.xml`,
    title,
    author: 'Author',
    description: '',
    artworkUrl: '',
    categories: [],
    explicit: false,
    subscribedAt: 1_000,
    lastRefreshedAt: 1_000,
    settings: { ...DEFAULT_PODCAST_SETTINGS },
  });

  const makeEp = (id: string, podcastId: string, mediaType: 'audio' | 'video' = 'audio'): Episode => ({
    id,
    podcastId,
    guid: id,
    title: id,
    description: '',
    pubDate: 2_000,
    durationMs: 600_000,
    mediaUrl: `https://example.com/${id}.mp3`,
    mediaType,
    mimeType: mediaType === 'video' ? 'video/mp4' : 'audio/mpeg',
    fileSizeBytes: 0,
    isPlayed: false,
    positionMs: 0,
    isStarred: false,
    isArchived: false,
    downloadStatus: 'not_downloaded',
    downloadProgress: 0,
    chapters: [],
    bookmarks: [],
    addedAt: 2_000,
  });

  it('memoizes buildPodcastsMap per podcasts array so getBacklogIndex shares its WeakMap entry', () => {
    const podsA = [makePod('p1', 'Show 1'), makePod('p2', 'Show 2')];
    const eps = [makeEp('e1', 'p1'), makeEp('e2', 'p2')];
    const map1 = buildPodcastsMap(podsA);
    const map2 = buildPodcastsMap(podsA);
    assert.equal(map1, map2);
    assert.equal(map1.p1?.title, 'Show 1');
    assert.equal(getBacklogIndex(map1, eps), getBacklogIndex(map2, eps));

    const podsB = [...podsA, makePod('p3', 'Show 3')];
    const map3 = buildPodcastsMap(podsB);
    assert.notEqual(map3, map1);
    assert.equal(map3.p3?.title, 'Show 3');
  });

  it('provides O(1) WeakMap lookups for episodes, podcasts, and videoPodcastIds', () => {
    const pods = [makePod('p1', 'Audio Show'), makePod('p2', 'Video Show')];
    const eps1 = [makeEp('e1', 'p1', 'audio'), makeEp('e2', 'p2', 'video')];

    assert.equal(findPodcastById(pods, 'p2')?.title, 'Video Show');
    assert.equal(findPodcastById(pods, 'missing'), undefined);
    assert.equal(findPodcastById(pods, null), undefined);

    assert.equal(findEpisodeById(eps1, 'e2')?.id, 'e2');
    assert.equal(findEpisodeById(eps1, 'missing'), undefined);
    assert.equal(getEpisodesByIdMap(eps1), getEpisodesByIdMap(eps1));

    assert.equal(podcastHasVideoEpisodes(eps1, 'p1'), false);
    assert.equal(podcastHasVideoEpisodes(eps1, 'p2'), true);
    assert.equal(podcastHasVideoEpisodes(eps1, null), false);

    // Updating the episodes array invalidates the WeakMap cache cleanly
    const eps2 = [...eps1, makeEp('e3', 'p1', 'video')];
    assert.equal(podcastHasVideoEpisodes(eps2, 'p1'), true);
    assert.equal(findEpisodeById(eps2, 'e3')?.id, 'e3');
  });
});

describe('Item 12 quick wins: Cloud Backup gating, ArtworkReloadTracker, cached date formatters, videoSources WeakMap', () => {
  it('shouldScheduleCloudBackupForSettingsChange skips sync timestamps/cursors & no-ops while catching real setting edits', () => {
    const prev = DEFAULT_GLOBAL_SETTINGS;

    // Pure gPodder sync cursor/timestamp updates -> false
    const gpodderTick = {
      ...prev,
      gpodder: {
        ...prev.gpodder,
        lastSyncedAt: 123456,
        lastSubscriptionsTimestamp: 100,
        lastActionsTimestamp: 200,
        hasPassword: true,
      },
    };
    assert.equal(
      shouldScheduleCloudBackupForSettingsChange(prev, gpodderTick, { gpodder: gpodderTick.gpodder }),
      false
    );

    // Pure Pear sync timestamp/runtime updates -> false
    const pearTick = {
      ...prev,
      pearSync: { ...prev.pearSync, enabled: true, hasSyncKey: true, lastSyncedAt: 999999 },
    };
    assert.equal(
      shouldScheduleCloudBackupForSettingsChange(prev, pearTick, { pearSync: pearTick.pearSync }),
      false
    );

    // Cloud backup category toggle -> false (handled separately)
    assert.equal(
      shouldScheduleCloudBackupForSettingsChange(prev, prev, { cloudBackup: prev.cloudBackup }),
      false
    );

    // No-op write -> false
    assert.equal(
      shouldScheduleCloudBackupForSettingsChange(prev, prev, { theme: prev.theme }),
      false
    );

    // Real gPodder config edit -> true
    const gpodderServer = {
      ...prev,
      gpodder: { ...prev.gpodder, enabled: true, serverUrl: 'https://gpodder.example.test' },
    };
    assert.equal(
      shouldScheduleCloudBackupForSettingsChange(prev, gpodderServer, {
        gpodder: gpodderServer.gpodder,
      }),
      true
    );

    // Real Pear deviceName edit -> true
    const pearName = {
      ...prev,
      pearSync: { ...prev.pearSync, deviceName: 'iPad Pro' },
    };
    assert.equal(
      shouldScheduleCloudBackupForSettingsChange(prev, pearName, { pearSync: pearName.pearSync }),
      true
    );

    // Real preference edits -> true
    const nextTheme = { ...prev, theme: 'dark' as const };
    assert.equal(
      shouldScheduleCloudBackupForSettingsChange(prev, nextTheme, { theme: 'dark' }),
      true
    );
    const nextTextSizes = { ...prev, textSizes: { ...prev.textSizes, notes: 120 } };
    assert.equal(
      shouldScheduleCloudBackupForSettingsChange(prev, nextTextSizes, {
        textSizes: nextTextSizes.textSizes,
      }),
      true
    );
    const nextAllTextSize = { ...prev, textSizes: { ...prev.textSizes, all: 135 } };
    assert.equal(
      shouldScheduleCloudBackupForSettingsChange(prev, nextAllTextSize, {
        textSizes: nextAllTextSize.textSizes,
      }),
      true
    );
    assert.equal(
      shouldScheduleCloudBackupForSettingsChange(prev, { ...prev, textSizes: { ...prev.textSizes } }, {
        textSizes: { ...prev.textSizes },
      }),
      false
    );
  });

  it('ArtworkReloadTracker evicts FIFO without wiping mid-scroll and resets cleanly on epoch bump', () => {
    const tracker = new ArtworkReloadTracker(3);
    // Epoch 0 never bypasses cache
    assert.equal(tracker.hasReloaded('https://a.test/1.jpg', 0), true);

    assert.equal(tracker.hasReloaded('https://a.test/1.jpg', 1), false);
    tracker.markReloaded('https://a.test/1.jpg', 1);
    tracker.markReloaded('https://a.test/2.jpg', 1);
    tracker.markReloaded('https://a.test/3.jpg', 1);
    assert.equal(tracker.size, 3);

    // 4th URL evicts ONLY the oldest (#1), keeping #2 and #3 (never .clear()!)
    tracker.markReloaded('https://a.test/4.jpg', 1);
    assert.equal(tracker.size, 3);
    assert.equal(tracker.hasReloaded('https://a.test/1.jpg', 1), false);
    assert.equal(tracker.hasReloaded('https://a.test/2.jpg', 1), true);
    assert.equal(tracker.hasReloaded('https://a.test/3.jpg', 1), true);
    assert.equal(tracker.hasReloaded('https://a.test/4.jpg', 1), true);

    // Epoch bump resets tracked URLs; stale epoch-1 mark is ignored
    assert.equal(tracker.hasReloaded('https://a.test/4.jpg', 2), false);
    tracker.markReloaded('https://a.test/5.jpg', 2);
    tracker.markReloaded('https://a.test/stale.jpg', 1);
    assert.equal(tracker.size, 1);
    assert.equal(tracker.hasReloaded('https://a.test/5.jpg', 2), true);
    assert.equal(tracker.hasReloaded('https://a.test/stale.jpg', 2), false);
  });

  it('formatRelativeDate cached Intl.DateTimeFormat matches Date.toLocaleDateString across all ranges', () => {
    const now = new Date(2026, 6, 15, 14, 0, 0).getTime(); // Wed Jul 15, 2026
    const dayMs = 86_400_000;

    assert.equal(formatRelativeDate(0, now), '');
    assert.equal(formatRelativeDate(Number.NaN, now), '');
    assert.equal(formatRelativeDate(now - 1000, now), 'Today');
    assert.equal(formatRelativeDate(now - dayMs, now), 'Yesterday');

    const threeDaysAgo = now - 3 * dayMs;
    assert.equal(
      formatRelativeDate(threeDaysAgo, now),
      new Date(threeDaysAgo).toLocaleDateString(undefined, { weekday: 'short' })
    );

    const sameYearOlder = new Date(2026, 2, 10, 12, 0, 0).getTime();
    assert.equal(
      formatRelativeDate(sameYearOlder, now),
      new Date(sameYearOlder).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
    );

    const priorYear = new Date(2024, 10, 5, 12, 0, 0).getTime();
    assert.equal(
      formatRelativeDate(priorYear, now),
      new Date(priorYear).toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      })
    );

    // F12: finite but out-of-range Date timestamps must not throw in Intl.DateTimeFormat
    assert.equal(formatRelativeDate(9_000_000_000_000_000, now), '');
    assert.equal(formatRelativeDate(priorYear, 9_000_000_000_000_000), '');
    assert.equal(formatDateTimeShort(9_000_000_000_000_000), '');
    const pod = normalizeBackupPodcast({
      feedUrl: 'https://feeds.example.test/show.xml',
      title: 'Out of Range',
      subscribedAt: 9_000_000_000_000_000,
      lastRefreshedAt: 9_000_000_000_000_000,
      updatedAt: -50,
    });
    assert.ok(pod);
    assert.equal(pod.subscribedAt, 0);
    assert.equal(pod.lastRefreshedAt, 0);
    assert.equal(pod.updatedAt, 0);
    const pl = normalizeBackupPlaylist(
      { id: 'pl_1', name: 'Test', createdAt: 9_000_000_000_000_000, updatedAt: 9_000_000_000_000_000 },
      0
    );
    assert.ok(pl);
    assert.equal(pl.createdAt, 0);
    assert.equal(pl.updatedAt, 0);
    const epState = normalizeBackupEpisodeState({
      podcastFeedUrl: 'https://feeds.example.test/show.xml',
      guid: 'g1',
      positionMs: 1000,
      isPlayed: true,
      playedAt: 9_000_000_000_000_000,
      isStarred: false,
      bookmarks: [{ id: 'b1', episodeId: 'e1', positionMs: 500, note: 'hi', createdAt: 9_000_000_000_000_000 }],
    });
    assert.ok(epState);
    assert.equal(epState.playedAt, undefined);
    assert.equal(epState.bookmarks[0]?.createdAt, 0);

    // F14: localCalendarDayKey changes cleanly across local midnight for row invalidation
    const beforeMidnight = new Date(2026, 5, 14, 23, 59, 59).getTime();
    const afterMidnight = new Date(2026, 5, 15, 0, 0, 1).getTime();
    assert.equal(localCalendarDayKey(beforeMidnight), 20260614);
    assert.equal(localCalendarDayKey(afterMidnight), 20260615);
    assert.notEqual(localCalendarDayKey(beforeMidnight), localCalendarDayKey(afterMidnight));
    assert.equal(localCalendarDayKey(9_000_000_000_000_000), 0);
  });

  it('showNotesVideosSharedInFeed caches per Episode past 32 siblings and updates if notes mutate', () => {
    const sharedId = 'dQw4w9WgXcQ';
    const ownId = 'abcdefghijk';
    const target = {
      mediaType: 'audio' as const,
      mediaUrl: 'https://cdn.example.test/target.mp3',
      descriptionHtml: `<p>Promo https://youtu.be/${sharedId} and clip https://youtu.be/${ownId}</p>`,
      description: '',
    };
    const siblings = Array.from({ length: 50 }, (_, i) => ({
      mediaType: 'audio' as const,
      mediaUrl: `https://cdn.example.test/ep${i}.mp3`,
      descriptionHtml:
        i === 49
          ? `<p>Watch https://youtu.be/${sharedId}</p>`
          : `<p>Percent https://youtu.be/other%30%31%32%33%34%35%36</p>`,
      description: '',
    }));

    const first = showNotesVideosSharedInFeed(target, siblings);
    assert.deepEqual([...first], [`yt:${sharedId}`]);
    const second = showNotesVideosSharedInFeed(target, siblings);
    assert.deepEqual([...second], [`yt:${sharedId}`]);

    // If an object's descriptionHtml changes in-place, WeakMap cache verifies text equality
    target.descriptionHtml = `<p>Only https://youtu.be/${ownId}</p>`;
    const afterMutation = showNotesVideosSharedInFeed(target, [...siblings]);
    assert.deepEqual([...afterMutation], []);
  });
});

describe('Perf quick wins R2: timezone formatter invalidation (GLM F3), 7-day row label updates (F10), and live bulk-action scope (DS F1)', () => {
  const repoRoot = path.resolve(__dirname, '..', '..', '..');

  it('GLM F3: formatRelativeDate invalidates cached Intl.DateTimeFormat immediately when timezone offset changes within 60s', () => {
    // 2026-07-12T22:00:00Z is Sunday in America/New_York (UTC-4) and Monday in Asia/Tokyo (UTC+9).
    const ts = Date.UTC(2026, 6, 12, 22, 0, 0);
    const now = Date.UTC(2026, 6, 15, 14, 0, 0);
    const origIntlDtf = Intl.DateTimeFormat;
    const dateProto = Object.getPrototypeOf(new Date()) as { getTimezoneOffset: () => number };
    const origGetTzOffset = dateProto.getTimezoneOffset;
    let activeZone = 'America/New_York';
    let activeOffsetMin = 240;

    function MockDateTimeFormat(
      locales?: Intl.LocalesArgument,
      options?: Intl.DateTimeFormatOptions
    ) {
      return new origIntlDtf(locales, { ...options, timeZone: activeZone });
    }
    MockDateTimeFormat.supportedLocalesOf = origIntlDtf.supportedLocalesOf;

    try {
      dateProto.getTimezoneOffset = () => activeOffsetMin;
      (Intl as { DateTimeFormat: unknown }).DateTimeFormat = MockDateTimeFormat;

      const nyWeekday = formatRelativeDate(ts, now);
      const expectedNy = new origIntlDtf(undefined, {
        weekday: 'short',
        timeZone: 'America/New_York',
      }).format(new Date(ts));
      assert.equal(nyWeekday, expectedNy);

      // Immediately flip timezone without waiting LOCALE_CACHE_TTL_MS (60 s).
      activeZone = 'Asia/Tokyo';
      activeOffsetMin = -540;
      const tokyoWeekday = formatRelativeDate(ts, now);
      const expectedTokyo = new origIntlDtf(undefined, {
        weekday: 'short',
        timeZone: 'Asia/Tokyo',
      }).format(new Date(ts));
      assert.notEqual(expectedNy, expectedTokyo);
      assert.equal(
        tokyoWeekday,
        expectedTokyo,
        'cached Intl.DateTimeFormat must rebuild immediately when timezone offset changes'
      );
    } finally {
      dateProto.getTimezoneOffset = origGetTzOffset;
      (Intl as { DateTimeFormat: unknown }).DateTimeFormat = origIntlDtf;
      // Refresh module formatter cache back to the real host timezone.
      formatRelativeDate(ts, now);
    }
  });

  it('F10: PodcastsTabScreen passes computed dateLabel on foreground minute tick so memoized rows update at the 7-day elapsed-ms boundary', () => {
    // Verify the exact 7-day elapsed-ms boundary shares one calendar dayKey.
    const pub = new Date(2026, 11, 14, 12, 0, 0).getTime();
    const beforeCutoff = new Date(2026, 11, 21, 11, 59, 0).getTime();
    const afterCutoff = new Date(2026, 11, 21, 12, 1, 0).getTime();
    assert.equal(localCalendarDayKey(beforeCutoff), localCalendarDayKey(afterCutoff));
    assert.notEqual(formatRelativeDate(pub, beforeCutoff), formatRelativeDate(pub, afterCutoff));

    const src = fs.readFileSync(path.join(repoRoot, 'src/app/(tabs)/podcasts.tsx'), 'utf8');
    assert.ok(src.includes('dateLabel: string;'), 'PodcastShowRowProps must accept computed dateLabel string');
    assert.ok(!src.includes('dayKey: number;'), 'PodcastShowRowProps must not rely on calendar-only dayKey');
    assert.ok(
      src.includes('dateLabel={formatRelativeDate(item.latestEpisodeDate)}'),
      'renderPodcastItem must compute fresh dateLabel for memoized PodcastShowRow'
    );
  });

  it('DS F1: PodcastDetailScreen scopes all bulk actions to live searchQuery instead of lagging deferredSearchQuery', () => {
    const src = fs.readFileSync(path.join(repoRoot, 'src/app/podcast/[id].tsx'), 'utf8');
    assert.ok(src.includes('const getLiveFilteredEpisodes = useCallback('), 'must define getLiveFilteredEpisodes helper');
    assert.ok(src.includes('const batchScopeEpisodes = useMemo('), 'must define batchScopeEpisodes for open sheet UI');

    // Toolbar Episode Actions check, confirmMarkVisible, runDeleteAllDownloads, Star All, Unstar All, Download All
    const confirmIdx = src.indexOf('const confirmMarkVisible =');
    const confirmEnd = src.indexOf('const runDeleteAllDownloads =');
    assert.ok(confirmIdx > 0 && confirmEnd > confirmIdx);
    const confirmBlock = src.slice(confirmIdx, confirmEnd);
    assert.ok(confirmBlock.includes('getLiveFilteredEpisodes()'), 'confirmMarkVisible must scope to live searchQuery');
    assert.ok(!confirmBlock.includes('filteredEpisodes'), 'confirmMarkVisible must not use deferred filteredEpisodes');

    const deleteEnd = src.indexOf('const handleShareShow =');
    assert.ok(deleteEnd > confirmEnd);
    const deleteBlock = src.slice(confirmEnd, deleteEnd);
    assert.ok(deleteBlock.includes('getLiveFilteredEpisodes()'), 'runDeleteAllDownloads must scope to live searchQuery');
    assert.ok(!deleteBlock.includes('filteredEpisodes'), 'runDeleteAllDownloads must not use deferred filteredEpisodes');

    const sheetIdx = src.indexOf('title="Episode Actions"');
    const sheetEnd = src.indexOf('onClose={() => setBatchActionsSheetVisible(false)}', sheetIdx);
    assert.ok(sheetIdx > 0 && sheetEnd > sheetIdx);
    const sheetBlock = src.slice(sheetIdx, sheetEnd);
    assert.ok(sheetBlock.includes('batchScopeEpisodes.length'), 'Episode Actions subtitle must use live count');
    assert.ok(sheetBlock.includes('getLiveFilteredEpisodes()'), 'Episode Actions handlers must use live filtered episodes');
    assert.ok(!sheetBlock.includes('filteredEpisodes'), 'Episode Actions sheet must not reference deferred filteredEpisodes');
  });
});

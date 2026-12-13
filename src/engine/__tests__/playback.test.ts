import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_GLOBAL_SETTINGS,
  DEFAULT_PODCAST_SETTINGS,
  Episode,
  Playlist,
  Podcast,
} from '../../models/types';
import {
  canonicalMediaUrl,
  planRefreshedDownload,
  rebaseMediaUri,
  refreshedDownloadFields,
  selectStalePartFiles,
  selectTransfersToStop,
  shouldCommitDownload,
  shouldSniffDownloadForHtml,
  shouldStopTransfersOnNetworkChange,
  validateDownloadedPayload,
} from '../downloads/transferPolicy';
import { DownloadSlotGate } from '../downloads/downloadSlots';
import { DEFAULT_SMART_RULES } from '../playlists/smartPlaylistEngine';
import {
  buildSmartSpeedPreviewTimeline,
  expectedPreviewWavBytes,
  formatPreviewSeconds,
  previewCacheKey,
  SMART_SPEED_DESCRIPTIONS,
  SMART_SPEED_LEVEL_ORDER,
  synthesizeSmartSpeedPreviewWav,
  trimmedPauseDurationMs,
} from '../playback/smartSpeedPreview';
import { SMART_SPEED_PROFILES } from '../playback/smartSpeedProfiles';
import {
  planLibraryRetentionCleanup,
  selectEpisodesForRetentionCleanup,
} from '../downloads/retentionRules';
import {
  appendQueueEditLog,
  applyQueueEditAction,
  clearQueueRemoval,
  compactQueueEdits,
  consumePinnedEpisode,
  EMPTY_QUEUE_EDIT_LOG,
  EMPTY_QUEUE_EDITS,
  MAX_LOGGED_QUEUE_EDITS,
  MAX_PERSISTED_QUEUE_EDITS,
  mergeRefreshedQueue,
  NextEpisodeInput,
  pinQueueEpisode,
  QueueEditAction,
  queueEditActionsAfter,
  queueEditMarkForLoad,
  queueEditsFromActions,
  reinsertQueueEpisode,
  removeQueueEpisode,
  replayQueueEditActions,
  resolveNextEpisode,
  sanitizeQueueEdits,
} from '../playback/queueSelection';
import {
  correctSkipIntroStart,
  resolveResumePositionMs,
  resolveStartPositionMs,
} from '../playback/startPosition';
import {
  classifyExternalTransition,
  classifyLoadFailure,
  classifyLoadOutcome,
  computeLeveledVolume,
  isListenedForNotes,
  isLocalPlaybackSource,
  MIN_AUDIBLE_VOLUME,
  resolveResumeBackTargetMs,
  resumeClipEndMs,
  shouldPromptForSmartSpeedPermission,
} from '../playback/playbackTransitions';
import {
  detectSponsorChapters,
  findSmartSkipTarget,
  resolveEpisodeAdSegments,
  resolveExactAudioHash,
} from '../playback/smartSkip';
import { clampVolumeAdjustment, formatVolumeAdjustment } from '../playback/volumeAdjustment';
import {
  appendPodcastOnce,
  applyBulkPlayedState,
  captureDismissSnapshot,
  isReusedFeedAddress,
  isReusedFeedAddressError,
  removeEpisodeFromPlaylists,
  restoredShowAnchors,
  restoreDismissSnapshot,
  REUSED_FEED_ADDRESS_MESSAGE,
  reusedFeedAddressError,
  skippedRestoreShowsNote,
  syncCarriesEpisodeStates,
  withEpisodesAddedDuringRefresh,
  withPlayedState,
  withLiveShowSettings,
  withPlaylistPatch,
  withPodcastSettingsPatch,
} from '../library/libraryEdits';
import { buildBacklogIndex, isBacklogEpisode } from '../library/backlog';
import { applyPearEpisodeStates } from '../sync/pearApply';
import { PearEpisodeStateRecord } from '../sync/pearSyncModel';
import { getEpisodeSwipeActionConfig } from '../../components/swipeMath';

// Regression tests for the 2026-12-04 multi-model review fixes (downloads + playback batch).

const NOW = 1_800_000_000_000;
const MIN = 60_000;

function makePodcast(overrides: Partial<Podcast> = {}): Podcast {
  return {
    id: 'pod_1',
    feedUrl: 'https://example.com/feed.xml',
    title: 'Sample Podcast',
    author: 'Author',
    description: '',
    artworkUrl: '',
    categories: [],
    explicit: false,
    lastRefreshedAt: 0,
    subscribedAt: 0,
    updatedAt: 1000,
    settings: { ...DEFAULT_PODCAST_SETTINGS },
    ...overrides,
  };
}

function makeEpisode(overrides: Partial<Episode> = {}): Episode {
  return {
    id: 'ep_1',
    podcastId: 'pod_1',
    guid: 'guid_1',
    title: 'Episode 1',
    description: '',
    pubDate: NOW,
    durationMs: 20 * MIN,
    positionMs: 0,
    mediaUrl: 'https://cdn.example.com/ep1.mp3',
    mediaType: 'audio',
    mimeType: 'audio/mpeg',
    fileSizeBytes: 10_000_000,
    isPlayed: false,
    isStarred: false,
    downloadStatus: 'not_downloaded',
    downloadProgress: 0,
    chapters: [],
    bookmarks: [],
    addedAt: NOW,
    ...overrides,
  };
}

function makeManualPlaylist(ids: string[]): Playlist {
  return {
    id: 'pl_1',
    name: 'Mix',
    icon: 'list',
    isSmart: false,
    sortOrder: 'manual',
    continuousPlay: true,
    manualEpisodeIds: ids,
    displayOrder: 0,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

describe('transfers: network changes and queue pause (E30, E34)', () => {
  it('stops transfers only on a change into a blocking state', () => {
    assert.equal(shouldStopTransfersOnNetworkChange(null, 'none'), false);
    assert.equal(shouldStopTransfersOnNetworkChange('wifi_only', 'wifi_only'), false);
    assert.equal(shouldStopTransfersOnNetworkChange('none', 'wifi_only'), true);
    assert.equal(shouldStopTransfersOnNetworkChange('wifi_only', 'offline'), true);
    assert.equal(shouldStopTransfersOnNetworkChange('offline', 'none'), false);
  });

  it('pauses visible downloads, cancels stream caches, and keeps confirmed cellular downloads', () => {
    const transfers = {
      activeIds: ['visible', 'bypassed', 'cache'],
      silentIds: new Set(['cache']),
      wifiBypassIds: new Set(['bypassed']),
    };
    assert.deepEqual(selectTransfersToStop(transfers, 'wifi_only', 'network'), {
      pauseIds: ['visible'],
      cancelIds: ['cache'],
    });
    assert.deepEqual(selectTransfersToStop(transfers, 'offline', 'network'), {
      pauseIds: ['visible', 'bypassed'],
      cancelIds: ['cache'],
    });
    assert.deepEqual(selectTransfersToStop(transfers, 'none', 'network'), {
      pauseIds: [],
      cancelIds: [],
    });
    // A queue pause leaves the stream cache of the playing episode alone.
    assert.deepEqual(selectTransfersToStop(transfers, 'none', 'user_pause'), {
      pauseIds: ['visible', 'bypassed'],
      cancelIds: [],
    });
  });
});

describe('transfers: refreshed enclosure URLs (E26, E27)', () => {
  const downloaded = makeEpisode({
    downloadStatus: 'downloaded',
    downloadProgress: 1,
    localFileUri: 'file:///docs/pine_media/ep_1.mp3',
    downloadedAt: NOW,
    mediaUrl: 'https://dts.podtrac.com/redirect.mp3/chtbl.com/track/ABC/cdn.example.com/ep1.mp3?token=1',
  });

  it('treats rotated tokens and tracking prefixes as the same media', () => {
    assert.equal(
      canonicalMediaUrl(downloaded.mediaUrl),
      canonicalMediaUrl('https://CDN.example.com/ep1.mp3?token=2')
    );
    assert.notEqual(
      canonicalMediaUrl('https://cdn.example.com/ep1.mp3'),
      canonicalMediaUrl('https://cdn.example.com/ep1-fixed.mp3')
    );
  });

  it('keeps the file when only the token rotates', () => {
    const plan = planRefreshedDownload(
      downloaded,
      { mediaUrl: 'https://cdn.example.com/ep1.mp3?token=2', mediaType: 'audio' },
      false
    );
    assert.deepEqual(plan, { action: 'keep', deleteFile: false });
    assert.equal(refreshedDownloadFields(downloaded, plan).localFileUri, downloaded.localFileUri);
  });

  it('re-queues an unplayed download and resets a played one when the media really changes', () => {
    const changed = { mediaUrl: 'https://cdn.example.com/ep1-fixed.mp3', mediaType: 'audio' as const };
    const requeue = planRefreshedDownload(downloaded, changed, false);
    assert.deepEqual(requeue, { action: 'requeue', deleteFile: true });
    const fields = refreshedDownloadFields(downloaded, requeue);
    assert.equal(fields.downloadStatus, 'queued');
    assert.equal(fields.localFileUri, undefined);

    const played = { ...downloaded, isPlayed: true };
    assert.deepEqual(planRefreshedDownload(played, changed, false), {
      action: 'reset',
      deleteFile: true,
    });
  });

  it('never deletes the file of the current, starred or started episode', () => {
    const changed = { mediaUrl: 'https://cdn.example.com/ep1-fixed.mp3', mediaType: 'audio' as const };
    const keep = { action: 'keep', deleteFile: false };
    assert.deepEqual(planRefreshedDownload(downloaded, changed, true), keep);
    assert.deepEqual(planRefreshedDownload({ ...downloaded, isStarred: true }, changed, false), keep);
    assert.deepEqual(
      planRefreshedDownload({ ...downloaded, positionMs: 5 * MIN }, changed, false),
      keep
    );
  });

  it('re-queues an in-flight transfer for new media and leaves other rows alone', () => {
    const changed = { mediaUrl: 'https://cdn.example.com/ep1-fixed.mp3', mediaType: 'audio' as const };
    const queued = makeEpisode({ downloadStatus: 'queued' });
    assert.deepEqual(planRefreshedDownload(queued, changed, false), {
      action: 'requeue',
      deleteFile: false,
    });
    assert.equal(planRefreshedDownload(makeEpisode(), changed, false).action, 'reset');
    const same = makeEpisode();
    assert.equal(planRefreshedDownload(same, same, false).action, 'unchanged');
  });

  it('commits a finished transfer only while the episode still points at that media', () => {
    const from = { mediaUrl: 'https://cdn.example.com/ep1.mp3?t=1', mediaType: 'audio' as const };
    assert.equal(shouldCommitDownload(from, { ...from, mediaUrl: 'https://cdn.example.com/ep1.mp3?t=2' }), true);
    assert.equal(shouldCommitDownload(from, { ...from, mediaUrl: 'https://cdn.example.com/other.mp3' }), false);
    assert.equal(shouldCommitDownload(from, { ...from, mediaType: 'video' }), false);
    assert.equal(shouldCommitDownload(from, undefined), false);
  });
});

describe('transfers: partial files, container moves, payload checks (E29, E33, E41)', () => {
  it('sweeps stale partial files but keeps those of queued episodes', () => {
    const files = ['ep_a.part', 'ep_a.resume.json', 'ep_b.part', 'ep_b.resume.json', 'ep_c.mp3'];
    assert.deepEqual(selectStalePartFiles(files, ['ep_a']), ['ep_b.part', 'ep_b.resume.json']);
  });

  it('rebases a stored media path onto the current app container', () => {
    const oldUri = 'file:///var/mobile/Containers/Data/Application/OLD/Documents/pine_media/ep_1.mp3';
    const mediaDir = 'file:///var/mobile/Containers/Data/Application/NEW/Documents/pine_media';
    assert.equal(
      rebaseMediaUri(oldUri, mediaDir),
      'file:///var/mobile/Containers/Data/Application/NEW/Documents/pine_media/ep_1.mp3'
    );
    assert.equal(rebaseMediaUri(undefined, mediaDir), undefined);
    assert.equal(rebaseMediaUri('file:///elsewhere/a.mp3', mediaDir), 'file:///elsewhere/a.mp3');
  });

  it('rejects empty files and HTML pages served in place of media', () => {
    assert.equal(validateDownloadedPayload({ sizeBytes: 0 }).ok, false);
    assert.equal(
      validateDownloadedPayload({ sizeBytes: 2048, leadingText: '<!DOCTYPE html><html>' }).ok,
      false
    );
    assert.equal(validateDownloadedPayload({ sizeBytes: 2048, leadingText: 'ID3\u0004' }).ok, true);
    assert.equal(shouldSniffDownloadForHtml(4096), true);
    assert.equal(shouldSniffDownloadForHtml(50_000_000), false);
    assert.equal(shouldSniffDownloadForHtml(0), false);
  });
});

describe('transfers: concurrency gate (E38)', () => {
  it('limits slot users, lets bypass transfers through, and frees each slot once', async () => {
    const gate = new DownloadSlotGate(1);
    const first = await gate.acquire('a', { useSlot: true });
    assert.equal(first.acquired, true);

    let secondGranted = false;
    const second = gate.acquire('b', { useSlot: true }).then((lease) => {
      secondGranted = lease.acquired;
      return lease;
    });
    const bypass = await gate.acquire('c', { useSlot: false });
    assert.equal(bypass.acquired, true);
    assert.equal(gate.runningCount, 1);
    assert.equal(gate.hasWaiter('b'), true);
    assert.equal(secondGranted, false);

    first.release();
    first.release();
    const lease = await second;
    assert.equal(secondGranted, true);
    assert.equal(gate.runningCount, 1);
    lease.release();
    assert.equal(gate.runningCount, 0);
  });

  it('denies a waiter whose download is cancelled', async () => {
    const gate = new DownloadSlotGate(1);
    await gate.acquire('a', { useSlot: true });
    const waiting = gate.acquire('b', { useSlot: true });
    gate.cancelWaiters('b');
    assert.equal((await waiting).acquired, false);
    assert.equal(gate.hasWaiter('b'), false);
  });
});

describe('retention (E36, UI-16)', () => {
  const podcast = makePodcast({
    settings: { ...DEFAULT_PODCAST_SETTINGS, episodesToKeep: '1', autoDeletePlayed: 'never' },
  });
  const auto = { downloadStatus: 'downloaded' as const, downloadedAutomatically: true };
  const newest = makeEpisode({ id: 'new', pubDate: NOW, ...auto });
  const started = makeEpisode({ id: 'started', pubDate: NOW - 1000, positionMs: 4 * MIN, ...auto });
  const oldest = makeEpisode({ id: 'old', pubDate: NOW - 2000, ...auto });

  it('keep-count never deletes an unplayed episode the listener has started', () => {
    const ids = selectEpisodesForRetentionCleanup(
      podcast,
      [newest, started, oldest],
      DEFAULT_GLOBAL_SETTINGS,
      null,
      NOW
    );
    assert.deepEqual(ids, ['old']);
  });

  it('the settings dry run lists exactly what per-show cleanup deletes', () => {
    const other = makePodcast({
      id: 'pod_2',
      settings: { ...DEFAULT_PODCAST_SETTINGS, autoDeletePlayed: 'immediately' },
    });
    const imported = makePodcast({ id: 'imported', isImportedMedia: true });
    const playedA = makeEpisode({ id: 'p2_a', podcastId: 'pod_2', isPlayed: true, ...auto });
    const playedCurrent = makeEpisode({ id: 'p2_cur', podcastId: 'pod_2', isPlayed: true, ...auto });
    const importedEp = makeEpisode({ id: 'imp', podcastId: 'imported', isPlayed: true, ...auto });
    const podcasts = [podcast, other, imported];
    const episodes = [newest, started, oldest, playedA, playedCurrent, importedEp];

    const preview = planLibraryRetentionCleanup({
      podcasts,
      episodes,
      settings: DEFAULT_GLOBAL_SETTINGS,
      currentlyPlayingEpisodeId: 'p2_cur',
      nowMs: NOW,
    });
    const cleanup = podcasts
      .filter((p) => !p.isImportedMedia)
      .flatMap((p) =>
        selectEpisodesForRetentionCleanup(
          p,
          episodes.filter((e) => e.podcastId === p.id),
          DEFAULT_GLOBAL_SETTINGS,
          'p2_cur',
          NOW
        )
      );
    assert.deepEqual(preview.slice().sort(), cleanup.slice().sort());
    assert.deepEqual(preview.slice().sort(), ['old', 'p2_a']);
  });
});

describe('next episode: Play Next and queue order win (E45, UI-13)', () => {
  const lowPriority = makePodcast({ id: 'low', settings: { ...DEFAULT_PODCAST_SETTINGS, priority: 50 } });
  const topPriority = makePodcast({ id: 'top', settings: { ...DEFAULT_PODCAST_SETTINGS, priority: 1 } });
  const podcastsById = { low: lowPriority, top: topPriority };
  const episodes = [
    makeEpisode({ id: 'A', podcastId: 'low' }),
    makeEpisode({ id: 'X', podcastId: 'low' }),
    makeEpisode({ id: 'B', podcastId: 'low' }),
    makeEpisode({ id: 'C', podcastId: 'top' }),
  ];
  const smartPlaylist: Playlist = {
    ...makeManualPlaylist([]),
    id: 'pl_smart',
    isSmart: true,
    sortOrder: 'newest_first',
    rules: { ...DEFAULT_SMART_RULES },
  };
  const base: NextEpisodeInput = {
    currentEpisodeId: 'A',
    queueIds: ['A', 'B'],
    queueEdits: EMPTY_QUEUE_EDITS,
    activePlaylist: makeManualPlaylist(['A', 'B', 'C']),
    episodes,
    podcastsById,
    priorityPlay: true,
    allowLoop: false,
    nowMs: NOW,
  };

  it('plays a Play Next episode before a higher-priority playlist episode', () => {
    const result = resolveNextEpisode({
      ...base,
      queueIds: ['A', 'X', 'B'],
      queueEdits: pinQueueEpisode(EMPTY_QUEUE_EDITS, 'X'),
    });
    assert.equal(result.nextId, 'X');
    assert.deepEqual(result.queueIds, ['A', 'X', 'B', 'C']);
  });

  it('keeps the order of a manual playlist: the user picked it', () => {
    assert.equal(resolveNextEpisode(base).nextId, 'B');
  });

  it('lets Priority Play choose inside a smart playlist', () => {
    assert.equal(resolveNextEpisode({ ...base, activePlaylist: smartPlaylist }).nextId, 'C');
  });

  it('lets Priority Play choose across shows without a playlist', () => {
    const result = resolveNextEpisode({
      ...base,
      queueIds: ['A', 'B', 'C'],
      activePlaylist: undefined,
    });
    assert.equal(result.nextId, 'C');
  });

  it('plays a Play Next episode before a higher-priority smart playlist episode', () => {
    const result = resolveNextEpisode({
      ...base,
      activePlaylist: smartPlaylist,
      queueIds: ['A', 'X', 'B'],
      queueEdits: pinQueueEpisode(EMPTY_QUEUE_EDITS, 'X'),
    });
    assert.equal(result.nextId, 'X');
  });

  it('never plays an episode the user removed, even when a smart playlist re-adds it', () => {
    const result = resolveNextEpisode({
      ...base,
      activePlaylist: smartPlaylist,
      queueIds: ['A', 'B', 'C'],
      queueEdits: removeQueueEpisode(EMPTY_QUEUE_EDITS, 'C'),
    });
    assert.ok(result.nextId !== null && result.nextId !== 'C');
    assert.equal(result.queueIds.includes('C'), false);
  });

  it('keeps Add to Queue items at the end and re-anchors a dropped current episode', () => {
    assert.deepEqual(
      mergeRefreshedQueue(['A', 'B', 'Y'], ['A', 'B', 'C'], 'A', new Set(['Y'])),
      ['A', 'B', 'C', 'Y']
    );
    assert.deepEqual(
      mergeRefreshedQueue(['A', 'X'], ['B', 'C'], 'A', new Set(['X'])),
      ['A', 'X', 'B', 'C']
    );
  });

  it('pinning undoes a removal, and playing consumes the pin', () => {
    const removed = removeQueueEpisode(EMPTY_QUEUE_EDITS, 'X');
    const pinned = pinQueueEpisode(removed, 'X');
    assert.deepEqual(pinned, { pinnedIds: ['X'], removedIds: [] });
    assert.deepEqual(consumePinnedEpisode(pinned, 'X'), { pinnedIds: [], removedIds: [] });
  });
});

describe('queue edits across restarts and swipe Delete (E45, UI-13, E57)', () => {
  it('restores saved edits, dropping malformed data and episodes no longer in the library', () => {
    const known = new Set(['A', 'X', 'C']);
    assert.deepEqual(
      sanitizeQueueEdits({ pinnedIds: ['X', 'gone', 7, 'X'], removedIds: ['C', 'gone', 'X'] }, known),
      { pinnedIds: ['X'], removedIds: ['C'] }
    );
    assert.deepEqual(sanitizeQueueEdits('junk', known), EMPTY_QUEUE_EDITS);
    assert.deepEqual(sanitizeQueueEdits(null, known), EMPTY_QUEUE_EDITS);
  });

  it('bounds the saved edits, keeping the newest', () => {
    const ids = Array.from({ length: MAX_PERSISTED_QUEUE_EDITS + 5 }, (_, i) => `ep_${i}`);
    const compact = compactQueueEdits({ pinnedIds: [], removedIds: ids });
    assert.equal(compact.removedIds.length, MAX_PERSISTED_QUEUE_EDITS);
    assert.equal(compact.removedIds[0], 'ep_5');
    const restored = sanitizeQueueEdits({ pinnedIds: [], removedIds: ids }, new Set(ids));
    assert.equal(restored.removedIds.length, MAX_PERSISTED_QUEUE_EDITS);
  });

  it('a restored removal still keeps the episode out after a playlist refresh', () => {
    const edits = sanitizeQueueEdits({ pinnedIds: [], removedIds: ['C'] }, new Set(['A', 'B', 'C']));
    const result = resolveNextEpisode({
      currentEpisodeId: 'A',
      queueIds: ['A', 'B'],
      queueEdits: edits,
      activePlaylist: makeManualPlaylist(['A', 'B', 'C']),
      episodes: ['A', 'B', 'C'].map((id) => makeEpisode({ id })),
      podcastsById: { pod_1: makePodcast() },
      priorityPlay: true,
      allowLoop: false,
      nowMs: NOW,
    });
    assert.deepEqual(result.queueIds, ['A', 'B']);
  });

  it('Undo of a swipe Delete clears the removal and puts the episode back in place', () => {
    const removed = removeQueueEpisode(EMPTY_QUEUE_EDITS, 'B');
    assert.deepEqual(clearQueueRemoval(removed, 'B'), EMPTY_QUEUE_EDITS);
    assert.equal(clearQueueRemoval(EMPTY_QUEUE_EDITS, 'B'), EMPTY_QUEUE_EDITS);
    assert.deepEqual(reinsertQueueEpisode(['A', 'C'], 'B', 1), ['A', 'B', 'C']);
    assert.deepEqual(reinsertQueueEpisode(['A'], 'B', 5), ['A', 'B']);
    assert.deepEqual(reinsertQueueEpisode(['B', 'A'], 'B', 1), ['A', 'B']);
  });
});

describe('start position (E46, E58)', () => {
  it('resumes a threshold-played episode and restarts one played to the end', () => {
    const duration = 10 * MIN;
    assert.equal(
      resolveResumePositionMs({ isPlayed: true, positionMs: duration - MIN, durationMs: duration }),
      duration - MIN
    );
    assert.equal(
      resolveResumePositionMs({ isPlayed: true, positionMs: duration - 5000, durationMs: duration }),
      0
    );
    assert.equal(resolveResumePositionMs({ isPlayed: true, positionMs: 5000, durationMs: 0 }), 0);
    assert.equal(resolveResumePositionMs({ isPlayed: false, positionMs: 5000, durationMs: 0 }), 5000);
  });

  it('applies Skip Intro only to a fresh start that it fits', () => {
    const fresh = { isPlayed: false, positionMs: 0, durationMs: 0 };
    assert.deepEqual(resolveStartPositionMs({ episode: fresh, skipIntroSeconds: 30 }), {
      startMs: 30_000,
      skipIntroApplied: true,
    });
    assert.deepEqual(
      resolveStartPositionMs({ episode: { ...fresh, durationMs: 20_000 }, skipIntroSeconds: 30 }),
      { startMs: 0, skipIntroApplied: false }
    );
    assert.deepEqual(
      resolveStartPositionMs({ episode: { ...fresh, positionMs: 9000 }, skipIntroSeconds: 30 }),
      { startMs: 9000, skipIntroApplied: false }
    );
    assert.deepEqual(
      resolveStartPositionMs({ episode: fresh, explicitStartMs: 42_000, skipIntroSeconds: 30 }),
      { startMs: 42_000, skipIntroApplied: false }
    );
  });

  it('corrects a Skip Intro start once the real duration shows a short episode', () => {
    assert.equal(correctSkipIntroStart(30_000, 20_000), 0);
    assert.equal(correctSkipIntroStart(30_000, 10 * MIN), null);
    assert.equal(correctSkipIntroStart(30_000, 0), null);
  });
});

describe('smart skip (E47, E48, E49, E50)', () => {
  const chapter = (id: string, startSec: number, title: string) => ({
    id,
    startMs: startSec * 1000,
    title,
  });

  it('keeps a precise AI boundary when a sponsor chapter overlaps it', () => {
    const { autoSkip: segments } = resolveEpisodeAdSegments({
      aiSegments: [{ startSec: 100, endSec: 130, confidence: 0.9 }],
      chapters: [chapter('c0', 0, 'Intro'), chapter('c1', 100, 'Sponsor: Acme'), chapter('c2', 300, 'Interview')],
      durationSec: 3600,
    });
    assert.equal(segments.length, 1);
    assert.equal(segments[0].startSec, 100);
    assert.equal(segments[0].endSec, 130);
    assert.equal(segments[0].source, 'ai');
    assert.equal(segments[0].sponsor, 'Acme');
  });

  it('does not treat ordinary topics as ads, but detects ad-only titles', () => {
    const ordinary = detectSponsorChapters(
      [
        chapter('c0', 0, 'Intro'),
        chapter('c1', 60, 'Commercial real estate'),
        chapter('c2', 180, 'How sponsorship changed cycling'),
        chapter('c3', 300, 'Wrap-up'),
      ],
      600
    );
    assert.deepEqual(ordinary, []);

    for (const title of ['Ad break', 'Commercial break', 'Sponsor: Squarespace']) {
      const found = detectSponsorChapters(
        [chapter('c0', 0, 'Intro'), chapter('c1', 60, title), chapter('c2', 120, 'Main')],
        600
      );
      assert.equal(found.length, 1, title);
      assert.ok(found[0].confidence >= 0.9, title);
    }
  });

  it('never joins a sure ad chapter with an unsure neighbour into one auto-skip', () => {
    const { autoSkip: segments } = resolveEpisodeAdSegments({
      chapters: [
        chapter('c0', 0, 'Intro'),
        chapter('c1', 60, 'Ad break'),
        chapter('c2', 120, 'Thanks to our sponsors and mail'),
        chapter('c3', 300, 'Main'),
      ],
      durationSec: 600,
    });
    assert.equal(segments.length, 2);
    const target = findSmartSkipTarget(70, segments, new Set());
    assert.equal(target?.endSec, 120);
    assert.equal(findSmartSkipTarget(130, segments, new Set()), null);
  });

  it('offers a weak chapter match as a button, never an automatic skip', () => {
    const weak = detectSponsorChapters(
      [chapter('c0', 0, 'Intro'), chapter('c1', 60, 'Thanks to our sponsors and mail'), chapter('c2', 120, 'Main')],
      600
    );
    assert.equal(weak.length, 1);
    assert.equal(findSmartSkipTarget(70, weak, new Set()), null);
  });

  it('keeps ads apart when real content sits between them', () => {
    const { autoSkip: apart } = resolveEpisodeAdSegments({
      aiSegments: [
        { startSec: 100, endSec: 130, confidence: 0.9 },
        { startSec: 132.5, endSec: 160, confidence: 0.9 },
      ],
      durationSec: 3600,
    });
    assert.equal(apart.length, 2);
    const { autoSkip: touching } = resolveEpisodeAdSegments({
      aiSegments: [
        { startSec: 100, endSec: 130, confidence: 0.9 },
        { startSec: 130.3, endSec: 160, confidence: 0.9 },
      ],
      durationSec: 3600,
    });
    assert.equal(touching.length, 1);
  });

  it('uses exact audio-hash segments only while the local file plays', () => {
    assert.equal(
      resolveExactAudioHash({ hashByEpisodeId: 'h1', hashByEpisodeKey: 'h2', playingLocalFile: false }),
      undefined
    );
    assert.equal(
      resolveExactAudioHash({ hashByEpisodeId: 'h1', hashByEpisodeKey: 'h2', playingLocalFile: true }),
      'h1'
    );
    assert.equal(resolveExactAudioHash({ hashByEpisodeKey: 'h2', playingLocalFile: true }), 'h2');
  });
});

describe('played state edits (E51, E65, E64)', () => {
  const played = makeEpisode({ id: 'played', isPlayed: true, playedAt: NOW, positionMs: 20 * MIN });
  const started = makeEpisode({ id: 'started', positionMs: 5000 });
  const fresh = makeEpisode({ id: 'fresh' });

  it('Mark Unplayed also resets an unplayed episode that has a saved position', () => {
    const result = applyBulkPlayedState([played, started, fresh], () => true, false, NOW);
    assert.deepEqual(
      result.changed.map((e) => e.id),
      ['played', 'started']
    );
    assert.ok(result.episodes.every((e) => !e.isPlayed && e.positionMs === 0));
  });

  it('Mark Played changes only unplayed episodes and returns the same array when nothing changes', () => {
    const result = applyBulkPlayedState([played, fresh], () => true, true, NOW);
    assert.deepEqual(result.changed.map((e) => e.id), ['fresh']);
    assert.equal(result.changed[0].positionMs, fresh.durationMs);
    const none = [played];
    assert.equal(applyBulkPlayedState(none, () => true, true, NOW).episodes, none);
  });

  it('only real listening counts for paid Notes capture', () => {
    assert.equal(isListenedForNotes('manual'), false);
    assert.equal(isListenedForNotes('threshold'), true);
    assert.equal(isListenedForNotes('finished'), true);
  });
});

describe('playback transitions (E31, E52, E55, E61, E62, E63)', () => {
  it('a resumed clip keeps its end while still inside the clip', () => {
    assert.equal(resumeClipEndMs(60_000, 30_000), 60_000);
    assert.equal(resumeClipEndMs(60_000, 60_000), null);
    assert.equal(resumeClipEndMs(null, 0), null);
  });

  it('detects lock-screen pauses and resumes the app did not make', () => {
    const loaded = { isLoaded: true, isBuffering: false, didJustFinish: false };
    assert.equal(
      classifyExternalTransition({
        previousStatusPlaying: true,
        status: { ...loaded, isPlaying: false },
        storeIsPlaying: true,
      }),
      'external_pause'
    );
    assert.equal(
      classifyExternalTransition({
        previousStatusPlaying: false,
        status: { ...loaded, isPlaying: true },
        storeIsPlaying: false,
      }),
      'external_resume'
    );
    assert.equal(
      classifyExternalTransition({
        previousStatusPlaying: true,
        status: { ...loaded, isPlaying: false, isBuffering: true },
        storeIsPlaying: true,
      }),
      'none'
    );
    assert.equal(
      classifyExternalTransition({
        previousStatusPlaying: true,
        status: { ...loaded, isPlaying: false },
        storeIsPlaying: false,
      }),
      'none'
    );
  });

  it('Resume-Back rewinds only after a real pause', () => {
    const base = { nowMs: NOW, positionMs: 60_000, resumeBackSeconds: 10 };
    assert.equal(resolveResumeBackTargetMs({ ...base, pausedAtMs: null }), null);
    assert.equal(resolveResumeBackTargetMs({ ...base, pausedAtMs: NOW - 3000 }), null);
    assert.equal(resolveResumeBackTargetMs({ ...base, pausedAtMs: NOW - MIN }), 50_000);
    assert.equal(
      resolveResumeBackTargetMs({ ...base, positionMs: 4000, pausedAtMs: NOW - MIN }),
      0
    );
    assert.equal(
      resolveResumeBackTargetMs({ ...base, resumeBackSeconds: 0, pausedAtMs: NOW - MIN }),
      null
    );
  });

  it('commits a load paused when the user paused during it', () => {
    assert.equal(classifyLoadOutcome({ superseded: true, requestIsCurrent: true }), 'discard');
    assert.equal(classifyLoadOutcome({ superseded: false, requestIsCurrent: false }), 'commit_paused');
    assert.equal(classifyLoadOutcome({ superseded: false, requestIsCurrent: true }), 'commit_playing');
  });

  it('a failed load is cleared by its own request unless a newer load started', () => {
    assert.equal(
      classifyLoadFailure({ requestId: 3, lastLoadStartRequestId: 3, currentRequestId: 3 }),
      'current'
    );
    // Pause bumps the request counter but starts no load: the failed load is still ours.
    assert.equal(
      classifyLoadFailure({ requestId: 3, lastLoadStartRequestId: 3, currentRequestId: 4 }),
      'paused'
    );
    assert.equal(
      classifyLoadFailure({ requestId: 3, lastLoadStartRequestId: 5, currentRequestId: 5 }),
      'newer_load'
    );
  });

  it('the leveler keeps the sleep-timer fade', () => {
    assert.equal(computeLeveledVolume(1, 1, 0.5), 0.5);
    assert.equal(computeLeveledVolume(1, 1.5, 0.5), 0.75);
    assert.equal(computeLeveledVolume(1, 2, 1), 1);
    assert.equal(computeLeveledVolume(1, 1, 0), MIN_AUDIBLE_VOLUME);
  });

  it('asks for the Smart Speed microphone permission once, only on screen', () => {
    const ask = { granted: null, alreadyPrompted: false, appIsActive: true };
    assert.equal(shouldPromptForSmartSpeedPermission(ask), true);
    assert.equal(shouldPromptForSmartSpeedPermission({ ...ask, appIsActive: false }), false);
    assert.equal(shouldPromptForSmartSpeedPermission({ ...ask, alreadyPrompted: true }), false);
    assert.equal(shouldPromptForSmartSpeedPermission({ ...ask, granted: true }), false);
  });

  it('knows when the player plays the local file', () => {
    const local = { downloadStatus: 'downloaded' as const, localFileExists: true };
    assert.equal(isLocalPlaybackSource(local), true);
    assert.equal(isLocalPlaybackSource({ ...local, localFileExists: false }), false);
    assert.equal(isLocalPlaybackSource({ ...local, overrideMediaUrl: 'https://x/v.m3u8' }), false);
    assert.equal(isLocalPlaybackSource({ ...local, downloadStatus: 'queued' }), false);
  });
});

describe('library edits (E39a, E44)', () => {
  it('removes a deleted imported episode from manual playlists', () => {
    const withIt = { ...makeManualPlaylist(['a', 'imp', 'b']), id: 'p1' };
    const without = { ...makeManualPlaylist(['a']), id: 'p2' };
    const result = removeEpisodeFromPlaylists([withIt, without], 'imp', NOW);
    assert.deepEqual(result.changed.map((p) => p.id), ['p1']);
    assert.deepEqual(result.playlists[0].manualEpisodeIds, ['a', 'b']);
    assert.equal(result.playlists[1], without);
    const untouched = [without];
    assert.equal(removeEpisodeFromPlaylists(untouched, 'imp', NOW).playlists, untouched);
  });

  it('adds the Imported Media container only once', () => {
    const container = makePodcast({ id: 'imported', isImportedMedia: true });
    const once = appendPodcastOnce([], container);
    assert.equal(appendPodcastOnce(once, { ...container }).length, 1);
  });
});

describe('swipe Delete safety and Undo (UI-10)', () => {
  it('a full swipe cannot delete a starred or started episode', () => {
    const unplayed = { downloadStatus: 'downloaded' as const, isPlayed: false };
    assert.equal(getEpisodeSwipeActionConfig(unplayed, undefined, false).allowFullSwipe, true);
    const starred = getEpisodeSwipeActionConfig({ ...unplayed, isStarred: true }, undefined, false);
    assert.equal(starred.enabled, true);
    assert.equal(starred.allowFullSwipe, false);
    assert.equal(
      getEpisodeSwipeActionConfig({ ...unplayed, positionMs: 5000 }, undefined, false).allowFullSwipe,
      false
    );
    assert.equal(getEpisodeSwipeActionConfig(unplayed, undefined, true).allowFullSwipe, false);
  });

  it('the Undo snapshot of the playing episode takes the live player position', () => {
    const playing = makeEpisode({ id: 'B', positionMs: 60_000 });
    const snapshot = captureDismissSnapshot(playing, {
      livePositionMs: 95_000,
      queueIds: ['A', 'B', 'C'],
    });
    assert.equal(snapshot.positionMs, 95_000);
    assert.equal(snapshot.queueIndex, 1);
    assert.equal(captureDismissSnapshot(playing, { livePositionMs: 0 }).positionMs, 60_000);
    assert.equal(captureDismissSnapshot(playing).queueIndex, -1);
  });

  it('Undo restores played state, played date and position', () => {
    const ep = makeEpisode({ positionMs: 7000 });
    const snapshot = captureDismissSnapshot(ep);
    const dismissed = withPlayedState(ep, true, NOW);
    const restored = restoreDismissSnapshot(dismissed, snapshot, {
      nowMs: NOW + 1000,
      syncOn: false,
    });
    assert.equal(restored.isPlayed, false);
    assert.equal(restored.playedAt, undefined);
    assert.equal(restored.positionMs, 7000);
  });

  it('Undo keeps an untouched back-catalogue episode out of Unplayed (round 4 E5)', () => {
    const podcast = makePodcast({ subscribedAt: NOW });
    const newest = makeEpisode({ id: 'newest', pubDate: NOW - MIN });
    const older = makeEpisode({ id: 'older', pubDate: NOW - 10 * MIN });
    const snapshot = captureDismissSnapshot(older);
    const dismissed = withPlayedState(older, true, NOW + 1000);
    const restored = restoreDismissSnapshot(dismissed, snapshot, {
      nowMs: NOW + 2000,
      syncOn: false,
    });
    assert.equal(restored.updatedAt, undefined);
    const index = buildBacklogIndex([podcast], [newest, restored]);
    assert.equal(isBacklogEpisode(older, buildBacklogIndex([podcast], [newest, older])), true);
    assert.equal(isBacklogEpisode(restored, index), true);
  });

  it('with sync on, Undo outranks the synced swipe so the next sync cannot replay it', () => {
    const older = makeEpisode({ id: 'older', guid: 'g-older' });
    const snapshot = captureDismissSnapshot(older, { syncOn: true });
    const dismissed = withPlayedState(older, true, NOW + 1000);
    // Sync switched off before the Undo: the swipe may still have left the device.
    const restored = restoreDismissSnapshot(dismissed, snapshot, {
      nowMs: NOW + 2000,
      syncOn: false,
    });
    assert.equal(restored.updatedAt, NOW + 2000);
    const exact = restoreDismissSnapshot(dismissed, captureDismissSnapshot(older), {
      nowMs: NOW + 2000,
      syncOn: false,
    });
    const syncedSwipe: PearEpisodeStateRecord = {
      podcastFeedUrl: 'https://example.com/feed.xml',
      guid: 'g-older',
      positionMs: dismissed.positionMs,
      durationMs: dismissed.durationMs,
      isPlayed: true,
      playedAt: NOW + 1000,
      isStarred: false,
      bookmarks: [],
      updatedAt: NOW + 1000,
    };
    const applySwipe = (ep: Episode) =>
      applyPearEpisodeStates([ep], {
        feedUrlByPodcastId: new Map([['pod_1', syncedSwipe.podcastFeedUrl]]),
        statesByKey: new Map([[`${syncedSwipe.podcastFeedUrl}::g-older`, syncedSwipe]]),
        playingEpisodeId: null,
        deletedBookmarks: {},
      }).episodes[0];
    assert.equal(applySwipe(restored).isPlayed, false);
    // The older revision would lose to the synced swipe: why sync needs the newer one.
    assert.equal(applySwipe(exact).isPlayed, true);
  });

  it('episode states leave the device only with Pear paired or gPodder on', () => {
    const base = DEFAULT_GLOBAL_SETTINGS;
    assert.equal(syncCarriesEpisodeStates(base), false);
    const pearOn = { ...base.pearSync, enabled: true, hasSyncKey: true };
    assert.equal(syncCarriesEpisodeStates({ ...base, pearSync: pearOn }), true);
    const pearUnpaired = { ...pearOn, hasSyncKey: false };
    assert.equal(syncCarriesEpisodeStates({ ...base, pearSync: pearUnpaired }), false);
    const gpodderOn = { ...base.gpodder, enabled: true };
    assert.equal(syncCarriesEpisodeStates({ ...base, gpodder: gpodderOn }), true);
  });
});

describe('queue edits made while an episode loads (round 4 E1)', () => {
  const playNext = (episodeId: string): QueueEditAction => ({ kind: 'play_next', episodeId });
  const addToEnd = (episodeId: string): QueueEditAction => ({ kind: 'add_to_end', episodeId });
  const remove = (episodeId: string): QueueEditAction => ({ kind: 'remove', episodeId });
  const restore = (episodeId: string): QueueEditAction => ({ kind: 'restore', episodeId });

  it('commits the loaded queue as it is when nothing changed meanwhile', () => {
    assert.deepEqual(replayQueueEditActions(['A', 'B', 'C'], 'B', []), ['A', 'B', 'C']);
  });

  it('a Play Next made during the load plays right after the new episode', () => {
    const merged = replayQueueEditActions(['A', 'B', 'C'], 'B', [playNext('P1'), playNext('P2')]);
    assert.deepEqual(merged, ['A', 'B', 'P2', 'P1', 'C']);
  });

  it('Play Next again on an episode already pinned moves it up', () => {
    assert.deepEqual(replayQueueEditActions(['A', 'B', 'C', 'P'], 'B', [playNext('P')]), [
      'A',
      'B',
      'P',
      'C',
    ]);
  });

  it('an Add to Queue made during the load goes last, even after an empty Up Next', () => {
    assert.deepEqual(replayQueueEditActions(['B', 'C'], 'B', [addToEnd('D')]), ['B', 'C', 'D']);
    assert.deepEqual(replayQueueEditActions(['B', 'D', 'C'], 'B', [addToEnd('D')]), [
      'B',
      'D',
      'C',
    ]);
  });

  it('an episode removed during the load stays out, and Undo puts it back in place', () => {
    assert.deepEqual(replayQueueEditActions(['A', 'B', 'C', 'E'], 'B', [remove('C')]), [
      'A',
      'B',
      'E',
    ]);
    assert.deepEqual(
      replayQueueEditActions(['A', 'B', 'C', 'E'], 'B', [remove('C'), restore('C')]),
      ['A', 'B', 'C', 'E']
    );
    assert.deepEqual(replayQueueEditActions(['A', 'B'], 'B', [restore('Z')]), ['A', 'B']);
    const addedThenUndone = [addToEnd('X'), remove('X'), restore('X')];
    assert.deepEqual(replayQueueEditActions(['A', 'B'], 'B', addedThenUndone), ['A', 'B', 'X']);
    // Swiped while already out of the queue: its Undo leaves the queue as it was.
    const swipedWhileOut = [addToEnd('X'), remove('X'), remove('X'), restore('X')];
    assert.deepEqual(replayQueueEditActions(['A', 'B'], 'B', swipedWhileOut), ['A', 'B']);
  });

  it('never moves or drops the episode being loaded', () => {
    const merged = replayQueueEditActions(['A', 'B', 'C'], 'B', [playNext('B'), remove('B')]);
    assert.deepEqual(merged, ['A', 'B', 'C']);
  });

  it('the live actions keep their placement rules', () => {
    assert.deepEqual(applyQueueEditAction(['A', 'B'], 'A', playNext('X')), ['A', 'X', 'B']);
    assert.deepEqual(applyQueueEditAction(['A', 'B'], 'Z', playNext('X')), ['X', 'A', 'B']);
    assert.deepEqual(applyQueueEditAction(['A', 'B'], null, playNext('B')), ['B', 'A']);
    assert.deepEqual(applyQueueEditAction(['A', 'B'], 'A', addToEnd('A')), ['A', 'B']);
  });

  it('a new queue keeps only the edits made during its load', () => {
    const actions = [playNext('P'), remove('R'), remove('C'), restore('C')];
    assert.deepEqual(queueEditsFromActions(actions), { pinnedIds: ['P'], removedIds: ['R'] });
    assert.deepEqual(queueEditsFromActions([]), EMPTY_QUEUE_EDITS);
  });

  it('the edit log returns the edits after a mark and stays bounded', () => {
    const first = appendQueueEditLog(EMPTY_QUEUE_EDIT_LOG, remove('A'));
    const log = appendQueueEditLog(first, playNext('B'));
    assert.deepEqual(queueEditActionsAfter(log, 1), [playNext('B')]);
    assert.deepEqual(queueEditActionsAfter(log, log.lastSeq), []);
    let long = EMPTY_QUEUE_EDIT_LOG;
    for (let i = 0; i < MAX_LOGGED_QUEUE_EDITS + 5; i++) {
      long = appendQueueEditLog(long, remove(`e${i}`));
    }
    assert.equal(long.entries.length, MAX_LOGGED_QUEUE_EDITS);
    assert.equal(long.lastSeq, MAX_LOGGED_QUEUE_EDITS + 5);
    assert.deepEqual(queueEditActionsAfter(long, long.lastSeq - 1), [
      remove(`e${MAX_LOGGED_QUEUE_EDITS + 4}`),
    ]);
  });
});

describe('edits apply onto the live record (round 4 E2, E3, E4)', () => {
  it('a show settings edit keeps what a refresh committed while the password saved', () => {
    const live = makePodcast({
      etag: 'fresh',
      lastModified: 'Tue, 01 Dec 2026 10:00:00 GMT',
      feedUrl: 'https://example.com/moved.xml',
      nextRefreshAt: NOW + MIN,
    });
    const updated = withPodcastSettingsPatch(live, { playbackSpeed: 1.5 }, {
      hasPassword: true,
      revision: NOW,
    });
    assert.equal(updated.etag, 'fresh');
    assert.equal(updated.lastModified, live.lastModified);
    assert.equal(updated.feedUrl, 'https://example.com/moved.xml');
    assert.equal(updated.nextRefreshAt, NOW + MIN);
    assert.equal(updated.settings.playbackSpeed, 1.5);
    assert.equal(updated.settings.hasPassword, true);
    assert.equal(updated.updatedAt, NOW);
  });

  it('only a password edit changes hasPassword', () => {
    const live = makePodcast({ settings: { ...DEFAULT_PODCAST_SETTINGS, hasPassword: true } });
    const updated = withPodcastSettingsPatch(live, { hasPassword: false }, { revision: NOW });
    assert.equal(updated.settings.hasPassword, true);
    const cleared = withPodcastSettingsPatch(live, {}, { hasPassword: false, revision: NOW });
    assert.equal(cleared.settings.hasPassword, false);
  });

  it('a refresh that commits after a settings edit keeps the edit', () => {
    const atRefreshStart = makePodcast({ etag: 'old' });
    const refreshed = { ...atRefreshStart, etag: 'fresh', title: 'New title' };
    assert.equal(withLiveShowSettings(refreshed, atRefreshStart), refreshed);
    const edited = withPodcastSettingsPatch(atRefreshStart, { playbackSpeed: 1.5 }, {
      revision: NOW,
    });
    const committed = withLiveShowSettings(refreshed, edited);
    assert.equal(committed.settings.playbackSpeed, 1.5);
    assert.equal(committed.updatedAt, NOW);
    assert.equal(committed.etag, 'fresh');
    assert.equal(committed.title, 'New title');
  });

  it('a playlist edit keeps what another edit changed meanwhile', () => {
    const live: Playlist = { ...makeManualPlaylist(['a', 'b', 'c']), name: 'Renamed' };
    const updated = withPlaylistPatch(live, { manualEpisodeIds: ['b', 'a', 'c'] }, NOW + 5);
    assert.equal(updated.name, 'Renamed');
    assert.deepEqual(updated.manualEpisodeIds, ['b', 'a', 'c']);
    assert.equal(updated.updatedAt, NOW + 5);
  });

  it('a restored show keeps its subscribe time and settings revision', () => {
    assert.deepEqual(restoredShowAnchors({ subscribedAt: NOW, updatedAt: NOW + 5 }, NOW), {
      remoteSubscribedAt: NOW,
      remotePeerSubscribedAt: undefined,
      remoteUpdatedAt: NOW + 5,
    });
    // Untouched defaults keep revision 0, so they never beat another device's real edits.
    assert.deepEqual(restoredShowAnchors({ subscribedAt: 0, updatedAt: 0 }, NOW), {
      remoteSubscribedAt: undefined,
      remotePeerSubscribedAt: undefined,
      remoteUpdatedAt: 0,
    });
  });
});

describe('a new subscription never overwrites a moved show', () => {
  const OLD_FEED = 'https://feeds.example.com/old.xml';
  const NEW_FEED = 'https://new-host.example.com/show.xml';

  it('refuses when the row saved under the new id belongs to a show at another address', () => {
    // The moved show kept the id derived from OLD_FEED; its row now says NEW_FEED.
    assert.equal(isReusedFeedAddress(NEW_FEED, OLD_FEED), true);
  });

  it('goes ahead when no row has the id, or the row is the same feed', () => {
    assert.equal(isReusedFeedAddress(null, OLD_FEED), false);
    assert.equal(isReusedFeedAddress(undefined, OLD_FEED), false);
    assert.equal(isReusedFeedAddress('HTTPS://Feeds.Example.com/old.xml', OLD_FEED), false);
    assert.equal(isReusedFeedAddress('https://listener:pw@feeds.example.com/old.xml', OLD_FEED), false);
  });

  it('a path that differs only by case or a trailing slash is another address', () => {
    assert.equal(isReusedFeedAddress('https://feeds.example.com/Old.xml', OLD_FEED), true);
    assert.equal(isReusedFeedAddress('https://feeds.example.com/show/', 'https://feeds.example.com/show'), true);
  });

  it('names the refusal so restores can skip and count the show', () => {
    const error = reusedFeedAddressError('https://feeds.example.com/new.xml', 'pod_moved');
    assert.equal(error.message, REUSED_FEED_ADDRESS_MESSAGE);
    assert.equal(isReusedFeedAddressError(error), true);
    assert.equal(error.movedShowFeedUrl, 'https://feeds.example.com/new.xml', 'the restore gives it the skipped states');
    assert.equal(error.movedShowId, 'pod_moved', 'only when the backup record is that show');
    assert.equal(reusedFeedAddressError().movedShowFeedUrl, undefined);
    assert.equal(reusedFeedAddressError().movedShowId, undefined);
    assert.equal(isReusedFeedAddressError(new Error(REUSED_FEED_ADDRESS_MESSAGE)), false);
    assert.equal(isReusedFeedAddressError('ReusedFeedAddressError'), false);
    assert.equal(skippedRestoreShowsNote(0), '');
    assert.match(skippedRestoreShowsNote(1), /^ 1 show was skipped/);
    assert.match(skippedRestoreShowsNote(3), /^ 3 shows were skipped/);
  });
});

describe('volume adjustment range (E59b, UI-40)', () => {
  it('limits the setting to -3...0', () => {
    assert.equal(clampVolumeAdjustment(2), 0);
    assert.equal(clampVolumeAdjustment(-5), -3);
    assert.equal(clampVolumeAdjustment(-1.4), -1);
    assert.equal(clampVolumeAdjustment(-0.4), 0);
    assert.equal(clampVolumeAdjustment(Number.NaN), 0);
    assert.equal(formatVolumeAdjustment(3), '0');
    assert.equal(formatVolumeAdjustment(-2), '-2');
  });
});

describe('refresh and Archive playback where workstreams meet (final review FX1, FX2)', () => {
  it('a refresh keeps an episode restored from the Archive while it ran', () => {
    const kept = makeEpisode({ id: 'a' });
    const fromFeed = makeEpisode({ id: 'n', guid: 'guid_n' });
    const restored = makeEpisode({ id: 'restored_k', guid: 'archived-copy:k' });
    const committed = withEpisodesAddedDuringRefresh([kept, fromFeed], [kept, restored], new Set(['a']));
    assert.deepEqual(
      committed.map((e) => e.id),
      ['a', 'n', 'restored_k']
    );
    assert.equal(committed[2], restored);
  });

  it('a refresh never doubles an episode or brings back one it saw at its start', () => {
    const a = makeEpisode({ id: 'a' });
    const b = makeEpisode({ id: 'b' });
    // b was there when the refresh began, so leaving it out was the refresh's own choice.
    const dropped = withEpisodesAddedDuringRefresh([a], [a, b], new Set(['a', 'b']));
    assert.deepEqual(
      dropped.map((e) => e.id),
      ['a']
    );
    const unchanged = [a];
    assert.equal(withEpisodesAddedDuringRefresh(unchanged, [a], new Set(['a'])), unchanged);
  });

  it('Archive playback replays queue edits made while its link loaded', () => {
    let log = appendQueueEditLog(EMPTY_QUEUE_EDIT_LOG, { kind: 'remove', episodeId: 'old' });
    const atTap = log.lastSeq;
    log = appendQueueEditLog(log, { kind: 'play_next', episodeId: 'P' });
    const mark = queueEditMarkForLoad(log, atTap);
    log = appendQueueEditLog(log, { kind: 'add_to_end', episodeId: 'E' });
    const edits = queueEditActionsAfter(log, mark);
    assert.deepEqual(replayQueueEditActions(['archive:k'], 'archive:k', edits), [
      'archive:k',
      'P',
      'E',
    ]);
  });

  it('a play that did not wait reads the edit log from its own start', () => {
    const log = appendQueueEditLog(EMPTY_QUEUE_EDIT_LOG, { kind: 'play_next', episodeId: 'P' });
    assert.equal(queueEditMarkForLoad(log), log.lastSeq);
  });
});

describe('Smart Speed preview model & WAV generator', () => {
  it('derives plain-English labels and details directly from SMART_SPEED_PROFILES', () => {
    assert.deepEqual(SMART_SPEED_LEVEL_ORDER, ['gentle', 'balanced', 'strong']);
    for (const lvl of SMART_SPEED_LEVEL_ORDER) {
      const info = SMART_SPEED_DESCRIPTIONS[lvl];
      const profile = SMART_SPEED_PROFILES[lvl];
      assert.ok(info.label.length > 0);
      assert.ok(info.summary.includes(`${(profile.minSilenceHoldMs / 1000).toFixed(2)}s`));
      assert.ok(info.detail.includes(`${Number(profile.boostMultiplier.toFixed(2))}x`));
      assert.ok(previewCacheKey(lvl).includes(String(profile.minSilenceHoldMs)));
    }
  });

  it('trims pauses monotonically from off -> gentle -> balanced -> strong while keeping speech fixed', () => {
    const off = buildSmartSpeedPreviewTimeline('off');
    const gentle = buildSmartSpeedPreviewTimeline('gentle');
    const balanced = buildSmartSpeedPreviewTimeline('balanced');
    const strong = buildSmartSpeedPreviewTimeline('strong');

    assert.equal(off.phraseDurationMs, gentle.phraseDurationMs);
    assert.equal(gentle.phraseDurationMs, balanced.phraseDurationMs);
    assert.equal(balanced.phraseDurationMs, strong.phraseDurationMs);

    assert.ok(off.totalDurationMs > gentle.totalDurationMs);
    assert.ok(gentle.totalDurationMs > balanced.totalDurationMs);
    assert.ok(balanced.totalDurationMs > strong.totalDurationMs);
    assert.equal(trimmedPauseDurationMs(300, 'gentle'), 300);
    assert.equal(formatPreviewSeconds(4700), '4.7s');
  });

  it('synthesizes valid 16-bit PCM WAV headers with matching duration ordering', () => {
    const wavOff = synthesizeSmartSpeedPreviewWav('off');
    const wavGentle = synthesizeSmartSpeedPreviewWav('gentle');
    const wavStrong = synthesizeSmartSpeedPreviewWav('strong');

    const ascii = (buf: Uint8Array, start: number, len: number) =>
      String.fromCharCode(...buf.slice(start, start + len));
    assert.equal(ascii(wavOff, 0, 4), 'RIFF');
    assert.equal(ascii(wavOff, 8, 4), 'WAVE');
    assert.equal(ascii(wavOff, 12, 4), 'fmt ');
    assert.equal(ascii(wavOff, 36, 4), 'data');
    assert.equal(wavOff.byteLength, expectedPreviewWavBytes('off'));
    assert.equal(wavGentle.byteLength, expectedPreviewWavBytes('gentle'));
    assert.equal(wavStrong.byteLength, expectedPreviewWavBytes('strong'));
    assert.ok(wavOff.byteLength > wavGentle.byteLength);
    assert.ok(wavGentle.byteLength > wavStrong.byteLength);
  });
});

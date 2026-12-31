import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  DEFAULT_GLOBAL_SETTINGS,
  DEFAULT_PODCAST_SETTINGS,
  Episode,
  Playlist,
  Podcast,
} from '../../models/types';
import {
  canonicalMediaUrl,
  mediaDirFileName,
  planRefreshedDownload,
  planStartupMediaReconciliation,
  rebaseMediaUri,
  refreshedDownloadFields,
  selectOrphanArchiveTransfers,
  selectStalePartFiles,
  selectTransfersToStop,
  shouldCommitDownload,
  shouldSniffDownloadForHtml,
  shouldStopTransfersOnNetworkChange,
  validateDownloadedPayload,
} from '../downloads/transferPolicy';
import { DownloadSlotGate } from '../downloads/downloadSlots';
import { buildStableQueueEntries } from '../playback/playerTabs';
import { createBuiltInPlaylists, DEFAULT_SMART_RULES } from '../playlists/smartPlaylistEngine';
import { ARCHIVE_PLAYBACK_PODCAST_ID } from '../notes/archivePlayback';
import {
  compactRunIds,
  ContinuationContext,
  MAX_PERSISTED_RUN_IDS,
  MAX_UNPLAYED_SNAPSHOT,
  needsUnplayedAtCommit,
  resolveContinuousNext,
  sanitizeRunIds,
  UNPLAYED_PLAYLIST_ID,
} from '../playback/showContinuation';
import { buildShowQueueIds } from '../playback/showQueue';
import { orderPlaylistQueue, planPlaylistStart } from '../playback/playlistQueue';
import { canSeekInPlace, currentEpisodeTap, PendingPlaySlot } from '../playback/pendingPlays';
import {
  buildSmartSpeedPreviewTimeline,
  expectedPreviewWavBytes,
  formatPreviewSeconds,
  previewCacheKey,
  SMART_SPEED_DESCRIPTIONS,
  SMART_SPEED_LEVEL_ORDER,
  SmartSpeedPreviewMode,
  smartSpeedCappedNotice,
  synthesizeSmartSpeedPreviewWav,
  trimmedPauseDurationMs,
} from '../playback/smartSpeedPreview';
import { SMART_SPEED_PROFILES } from '../playback/smartSpeedProfiles';
import {
  planLibraryRetentionCleanup,
  retentionShieldIds,
  selectEpisodesForRetentionCleanup,
} from '../downloads/retentionRules';
import { CARPLAY_UP_NEXT_SOURCE, isCarPlayUpNextTap } from '../carplay/carplayModel';
import { playsAppPickedEntry } from '../playback/advanceTarget';
import {
  appendQueueEditLog,
  appendQueueEpisode,
  applyQueueEdit,
  applyQueueEditAction,
  clearQueueRemoval,
  compactQueueEdits,
  consumePinnedEpisode,
  dropQueuePins,
  EMPTY_QUEUE_EDIT_LOG,
  EMPTY_QUEUE_EDITS,
  isPlacedByListener,
  keepLiveQueueIds,
  MAX_LOGGED_QUEUE_EDITS,
  MAX_PERSISTED_QUEUE_EDITS,
  pinQueueEpisode,
  QueueEditAction,
  queueEditActionsAfter,
  queueEditMarkForLoad,
  recordQueueEditAction,
  reinsertQueueEpisode,
  removeQueueEpisode,
  replayQueueEdits,
  sanitizeQueueEdits,
} from '../playback/queueEdits';
import {
  mergeRefreshedQueue,
  NextEpisodeInput,
  QueuePlacements,
  keptQueueFor,
  resolveNextEpisode,
  returnPassedPins,
} from '../playback/queueSelection';
import {
  correctLoadedStart,
  correctSkipIntroStart,
  flushedProgress,
  holdAfterStatus,
  holdForClearedLoad,
  keepOnUnmark,
  progressForSave,
  playedMarkPosition,
  reachesSkipOutro,
  resolveResumePositionMs,
  resolveStartPositionMs,
  startCheckFor,
} from '../playback/startPosition';
import {
  APP_SEEK_LANDING_LIMIT_MS,
  consumeAppSeekForStatus,
  heldEndAfterStatus,
  positionToSave,
} from '../playback/heldEnd';
import {
  GPodderMarkHold,
  gpodderPlaySeconds,
  liveMarkDurations,
  markHoldsPlayActions,
  MarkHoldStatus,
} from '../playback/gpodderMarkHold';

import {
  classifyExternalTransition,
  classifyLoadFailure,
  advanceStillWanted,
  classifyLoadOutcome,
  CompletionMarks,
  completionMayAdvance,
  CompletionOutcome,
  completionRetentionShield,
  computeLeveledVolume,
  externalChangeIsListenerAction,
  isListenedForNotes,
  isLocalPlaybackSource,
  MIN_AUDIBLE_VOLUME,
  nextStillWanted,
  replacedEpisodeCleanup,
  resolveResumeBackTargetMs,
  selfPauseSettled,
  streamRecovered,
} from '../playback/playbackTransitions';
import {
  AUDIO_ACCESS_EXPLANATION,
  AUDIO_ACCESS_SETTINGS,
  AudioAccessResult,
  changeSmartSpeed,
  getSmartSpeedAudioAccess,
  noteSmartSpeedAudioAccess,
  smartSpeedActive,
  SmartSpeedSwitchSteps,
  subscribeSmartSpeedAudioAccess,
} from '../playback/smartSpeedAccess';
import {
  askWhileOnScreen,
  cancelStrandedQuestions,
  QuestionCopy,
  QuestionHost,
} from '../utils/screenAlert';
import {
  CLIP_ECHO_TOLERANCE_MS,
  clipBoundaryStep,
  clipEndsEpisode,
  clipStopMark,
  echoesClipStop,
  resumeClipEndMs,
} from '../playback/clipWindow';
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
import { priorityValueOf } from '../library/podcastPriority';
import { applyPearEpisodeStates } from '../sync/pearApply';
import { PearEpisodeStateRecord } from '../sync/pearSyncModel';
import { getEpisodeSwipeActionConfig } from '../../components/swipeMath';

// Regression tests for the 2026-12-04 multi-model review fixes (downloads + playback batch).

const NOW = 1_800_000_000_000;
/** The queue a load commits, with the edits made while it loaded replayed onto it. */
const replayQueueEditActions = (
  loadedQueue: readonly string[],
  loadedEpisodeId: string,
  actions: readonly QueueEditAction[]
) => replayQueueEdits(loadedQueue, loadedEpisodeId, actions).queue;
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

  it('sweeps Archive restore files no episode uses, never one an episode uses (1.0.2 review round 2: DeepSeek F5)', () => {
    const files = [
      'archive-transfer_k_1.mp3',
      'archive-transfer_k_2.mp3',
      'archive-transfer_k_3.part',
      'archive-transfer_k_3.resume.json',
      'ep_a.mp3',
    ];
    assert.deepEqual(selectOrphanArchiveTransfers(files, ['archive-transfer_k_1.mp3', 'ep_a.mp3']), [
      'archive-transfer_k_2.mp3',
    ]);
    const storeSrc = fs.readFileSync(path.resolve(__dirname, '../../../src/store/usePineStore.ts'), 'utf8');
    assert.ok(storeSrc.includes('reconcileMediaDirectoryOnStartup('));
    const dmSrc = fs.readFileSync(path.resolve(__dirname, '../../../src/engine/downloads/downloadManager.ts'), 'utf8');
    assert.ok(dmSrc.includes('planStartupMediaReconciliation('));
  });

  it('reconciles pine_media files in one listing while preserving external URIs, live transfers, and active imports', () => {
    const mediaDir = 'file:///var/mobile/Documents/pine_media/';
    assert.equal(mediaDirFileName(`${mediaDir}ep_ok.mp3`, mediaDir), 'ep_ok.mp3');
    assert.equal(mediaDirFileName(`${mediaDir}sub/ep.mp3`, mediaDir), null);
    assert.equal(mediaDirFileName(`${mediaDir}my%20file.mp3`, mediaDir), null);
    assert.equal(mediaDirFileName('file:///external/imported.mp3', mediaDir), null);

    const externalChecked: string[] = [];
    const plan = planStartupMediaReconciliation({
      mediaDirUri: mediaDir,
      mediaFileNames: [
        'ep_ok.mp3',
        'ep_queued.part',
        'ep_queued.resume.json',
        'ep_live.part',
        'ep_abandoned.part',
        'ep_abandoned.resume.json',
        'url_import_1.part',
        'archive-transfer_keep_1.mp3',
        'archive-transfer_orphan_2.mp3',
        'archive-transfer_live_3.mp3',
      ],
      activeTransferEpisodeIds: ['ep_live', 'archive-transfer:live:3'],
      activeImportPartNames: new Set(['url_import_1.part']),
      episodes: [
        { id: 'ep_ok', downloadStatus: 'downloaded', localFileUri: `${mediaDir}ep_ok.mp3` },
        { id: 'ep_missing', downloadStatus: 'downloaded', localFileUri: `${mediaDir}ep_missing.mp3` },
        { id: 'ep_no_uri', downloadStatus: 'downloaded', localFileUri: undefined },
        { id: 'ep_ext_ok', downloadStatus: 'downloaded', localFileUri: 'file:///external/ok.mp3' },
        { id: 'ep_ext_missing', downloadStatus: 'downloaded', localFileUri: 'file:///external/gone.mp3' },
        { id: 'ep_pct_ok', downloadStatus: 'downloaded', localFileUri: `${mediaDir}my%20file.mp3` },
        { id: 'ep_queued', downloadStatus: 'queued', localFileUri: undefined },
        { id: 'ep_arch_kept', downloadStatus: 'downloaded', localFileUri: `${mediaDir}archive-transfer_keep_1.mp3` },
      ],
      checkFileExists: (uri) => {
        externalChecked.push(uri);
        return uri === 'file:///external/ok.mp3' || uri === `${mediaDir}my%20file.mp3`;
      },
    });

    // Present pine_media files use O(1) Set without stat(); listing misses, external, and percent-encoded URIs confirm via checkFileExists.
    assert.deepEqual(externalChecked, [
      `${mediaDir}ep_missing.mp3`,
      'file:///external/ok.mp3',
      'file:///external/gone.mp3',
      `${mediaDir}my%20file.mp3`,
    ]);
    assert.deepEqual(plan.missingEpisodeIds, ['ep_missing', 'ep_no_uri', 'ep_ext_missing']);
    assert.deepEqual(plan.stalePartFileNames, ['ep_abandoned.part', 'ep_abandoned.resume.json']);
    assert.deepEqual(plan.orphanArchiveFileNames, ['archive-transfer_orphan_2.mp3']);
  });

  it('confirms directory-list misses with individual existence checks so empty/partial listings never clear downloads (F4)', () => {
    const mediaDir = 'file:///data/user/0/app/files/pine_media/';
    const existingUris = new Set([
      `${mediaDir}ep_1.mp3`,
      `${mediaDir}ep_2.mp3`,
    ]);
    const checkedOnEmpty: string[] = [];
    // Android File.listFiles() returning null becomes [] in expo-file-system.
    const emptyListPlan = planStartupMediaReconciliation({
      mediaDirUri: mediaDir,
      mediaFileNames: [],
      activeTransferEpisodeIds: [],
      activeImportPartNames: new Set(),
      episodes: [
        { id: 'ep_1', downloadStatus: 'downloaded', localFileUri: `${mediaDir}ep_1.mp3` },
        { id: 'ep_2', downloadStatus: 'downloaded', localFileUri: `${mediaDir}ep_2.mp3` },
        { id: 'ep_gone', downloadStatus: 'downloaded', localFileUri: `${mediaDir}ep_gone.mp3` },
      ],
      checkFileExists: (uri) => {
        checkedOnEmpty.push(uri);
        return existingUris.has(uri);
      },
    });
    assert.deepEqual(checkedOnEmpty, [
      `${mediaDir}ep_1.mp3`,
      `${mediaDir}ep_2.mp3`,
      `${mediaDir}ep_gone.mp3`,
    ]);
    assert.deepEqual(emptyListPlan.missingEpisodeIds, ['ep_gone']);
    assert.deepEqual(emptyListPlan.stalePartFileNames, []);
    assert.deepEqual(emptyListPlan.orphanArchiveFileNames, []);

    // Partial listing: present files still skip individual checks; misses are confirmed.
    const checkedOnPartial: string[] = [];
    const partialPlan = planStartupMediaReconciliation({
      mediaDirUri: mediaDir,
      mediaFileNames: ['ep_1.mp3'],
      activeTransferEpisodeIds: [],
      activeImportPartNames: new Set(),
      episodes: [
        { id: 'ep_1', downloadStatus: 'downloaded', localFileUri: `${mediaDir}ep_1.mp3` },
        { id: 'ep_2', downloadStatus: 'downloaded', localFileUri: `${mediaDir}ep_2.mp3` },
        { id: 'ep_gone', downloadStatus: 'downloaded', localFileUri: `${mediaDir}ep_gone.mp3` },
      ],
      checkFileExists: (uri) => {
        checkedOnPartial.push(uri);
        return existingUris.has(uri);
      },
    });
    assert.deepEqual(checkedOnPartial, [`${mediaDir}ep_2.mp3`, `${mediaDir}ep_gone.mp3`]);
    assert.deepEqual(partialPlan.missingEpisodeIds, ['ep_gone']);
  });

  it('preserves .part and .resume.json for downloads in pre-transfer downloading state (Carbon F1)', () => {
    const mediaDir = 'file:///var/mobile/Documents/pine_media/';
    const plan = planStartupMediaReconciliation({
      mediaDirUri: mediaDir,
      mediaFileNames: [
        'ep_starting.part',
        'ep_starting.resume.json',
        'ep_abandoned.part',
        'ep_abandoned.resume.json',
      ],
      activeTransferEpisodeIds: [],
      activeImportPartNames: new Set(),
      episodes: [
        // Flipped synchronously to 'downloading' in downloadEpisode() while awaiting DB/keychain/archive link
        // before downloadEpisodeMedia() registers ep_starting in active transfers.
        { id: 'ep_starting', downloadStatus: 'downloading', localFileUri: undefined },
        { id: 'ep_abandoned', downloadStatus: 'not_downloaded', localFileUri: undefined },
      ],
      checkFileExists: () => false,
    });
    assert.deepEqual(plan.stalePartFileNames, ['ep_abandoned.part', 'ep_abandoned.resume.json']);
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

  it('single-pass and scoped planLibraryRetentionCleanup match legacy per-show cleanup on a mixed library', () => {
    const HOUR = 3_600_000;
    const DAY = 24 * HOUR;
    const settings = {
      ...DEFAULT_GLOBAL_SETTINGS,
      episodesToKeepDefault: '2' as const,
      autoDeletePlayedDefault: 'after_7d' as const,
    };

    const podImmediate = makePodcast({
      id: 'pod_imm',
      settings: { ...DEFAULT_PODCAST_SETTINGS, autoDeletePlayed: 'immediately', episodesToKeep: 'all' },
    });
    const pod24hKeep1 = makePodcast({
      id: 'pod_24h',
      settings: { ...DEFAULT_PODCAST_SETTINGS, autoDeletePlayed: 'after_24h', episodesToKeep: '1' },
    });
    const pod7dGlobal = makePodcast({
      id: 'pod_global',
      settings: { ...DEFAULT_PODCAST_SETTINGS, autoDeletePlayed: 'global', episodesToKeep: 'global' },
    });
    const pod30dAllUnplayed = makePodcast({
      id: 'pod_30d',
      settings: { ...DEFAULT_PODCAST_SETTINGS, autoDeletePlayed: 'after_30d', episodesToKeep: 'all_unplayed' },
    });
    const podNeverKeep2 = makePodcast({
      id: 'pod_never',
      settings: { ...DEFAULT_PODCAST_SETTINGS, autoDeletePlayed: 'never', episodesToKeep: '2' },
    });
    const podImported = makePodcast({
      id: 'pod_imp',
      isImportedMedia: true,
      settings: { ...DEFAULT_PODCAST_SETTINGS, autoDeletePlayed: 'immediately', episodesToKeep: '1' },
    });

    const podcasts = [podImmediate, pod24hKeep1, pod7dGlobal, pod30dAllUnplayed, podNeverKeep2, podImported];
    const dlAuto = { downloadStatus: 'downloaded' as const, downloadedAutomatically: true };
    const dlManual = { downloadStatus: 'downloaded' as const, downloadedAutomatically: false };

    const episodes = [
      // pod_imm: played immediately, starred protected, currentlyPlaying protected, not_downloaded ignored
      makeEpisode({ id: 'imm_played', podcastId: 'pod_imm', isPlayed: true, pubDate: NOW - 1000, ...dlAuto }),
      makeEpisode({ id: 'imm_starred', podcastId: 'pod_imm', isPlayed: true, isStarred: true, pubDate: NOW - 2000, ...dlAuto }),
      makeEpisode({ id: 'imm_playing', podcastId: 'pod_imm', isPlayed: true, pubDate: NOW - 3000, ...dlAuto }),
      makeEpisode({ id: 'imm_not_dl', podcastId: 'pod_imm', isPlayed: true, pubDate: NOW - 4000, downloadStatus: 'not_downloaded' }),
      makeEpisode({ id: 'imm_unplayed', podcastId: 'pod_imm', isPlayed: false, pubDate: NOW - 5000, ...dlAuto }),

      // pod_24h: after_24h boundary + keep 1 (manual & started protected; auto trimmed)
      makeEpisode({ id: 'h24_recent_played', podcastId: 'pod_24h', isPlayed: true, playedAt: NOW - 23 * HOUR, pubDate: NOW - 100, ...dlAuto }),
      makeEpisode({ id: 'h24_old_played', podcastId: 'pod_24h', isPlayed: true, playedAt: NOW - 25 * HOUR, pubDate: NOW - 200, ...dlAuto }),
      makeEpisode({ id: 'h24_no_playedAt', podcastId: 'pod_24h', isPlayed: true, playedAt: undefined, pubDate: NOW - 300, ...dlAuto }),
      makeEpisode({ id: 'h24_keep_top', podcastId: 'pod_24h', isPlayed: false, pubDate: NOW - 50, ...dlAuto }),
      makeEpisode({ id: 'h24_started', podcastId: 'pod_24h', isPlayed: false, positionMs: 30_000, pubDate: NOW - 400, ...dlAuto }),
      makeEpisode({ id: 'h24_manual', podcastId: 'pod_24h', isPlayed: false, pubDate: NOW - 500, ...dlManual }),
      makeEpisode({ id: 'h24_auto_trim', podcastId: 'pod_24h', isPlayed: false, pubDate: NOW - 600, ...dlAuto }),

      // pod_global: inherits after_7d & keep 2
      makeEpisode({ id: 'g_played_8d', podcastId: 'pod_global', isPlayed: true, playedAt: NOW - 8 * DAY, pubDate: NOW - 100, ...dlAuto }),
      makeEpisode({ id: 'g_played_6d', podcastId: 'pod_global', isPlayed: true, playedAt: NOW - 6 * DAY, pubDate: NOW - 200, ...dlAuto }),
      makeEpisode({ id: 'g_u1', podcastId: 'pod_global', isPlayed: false, pubDate: NOW - 50, ...dlAuto }),
      makeEpisode({ id: 'g_u2', podcastId: 'pod_global', isPlayed: false, pubDate: NOW - 150, ...dlAuto }),
      makeEpisode({ id: 'g_u3', podcastId: 'pod_global', isPlayed: false, pubDate: NOW - 250, ...dlAuto }),
      makeEpisode({ id: 'g_u4_manual', podcastId: 'pod_global', isPlayed: false, pubDate: NOW - 350, ...dlManual }),

      // pod_30d: after_30d & all_unplayed
      makeEpisode({ id: 'd30_old', podcastId: 'pod_30d', isPlayed: true, playedAt: NOW - 31 * DAY, pubDate: NOW - 100, ...dlAuto }),
      makeEpisode({ id: 'd30_fresh', podcastId: 'pod_30d', isPlayed: true, playedAt: NOW - 15 * DAY, pubDate: NOW - 200, ...dlAuto }),
      makeEpisode({ id: 'd30_u1', podcastId: 'pod_30d', isPlayed: false, pubDate: NOW - 300, ...dlAuto }),
      makeEpisode({ id: 'd30_u2', podcastId: 'pod_30d', isPlayed: false, pubDate: NOW - 400, ...dlAuto }),

      // pod_never: autoDeletePlayed never, keep 2 (played items past keep 2 ARE trimmed by episodesToKeep)
      makeEpisode({ id: 'nev_1', podcastId: 'pod_never', isPlayed: false, pubDate: NOW - 10, ...dlAuto }),
      makeEpisode({ id: 'nev_2', podcastId: 'pod_never', isPlayed: false, pubDate: NOW - 20, ...dlAuto }),
      makeEpisode({ id: 'nev_3_played', podcastId: 'pod_never', isPlayed: true, playedAt: NOW - 100 * DAY, pubDate: NOW - 30, ...dlManual }),
      makeEpisode({ id: 'nev_4_auto', podcastId: 'pod_never', isPlayed: false, pubDate: NOW - 40, ...dlAuto }),

      // pod_imp: imported media must NEVER be deleted
      makeEpisode({ id: 'imp_1', podcastId: 'pod_imp', isPlayed: true, playedAt: NOW - 100 * DAY, pubDate: NOW - 10, ...dlAuto }),
      makeEpisode({ id: 'imp_2', podcastId: 'pod_imp', isPlayed: false, pubDate: NOW - 20, ...dlAuto }),

      // Orphan episode belonging to an unsubscribed podcast
      makeEpisode({ id: 'orphan_1', podcastId: 'pod_removed', isPlayed: true, playedAt: NOW - 100 * DAY, pubDate: NOW - 10, ...dlAuto }),
    ];

    const legacyPlan = (subset: Podcast[], curId: string | null) =>
      subset
        .filter((p) => !p.isImportedMedia)
        .flatMap((p) =>
          selectEpisodesForRetentionCleanup(
            p,
            episodes.filter((e) => e.podcastId === p.id),
            settings,
            curId,
            NOW
          )
        );

    // Full library comparison
    const expectedAll = legacyPlan(podcasts, 'imm_playing');
    const actualAll = planLibraryRetentionCleanup({
      podcasts,
      episodes,
      settings,
      currentlyPlayingEpisodeId: 'imm_playing',
      nowMs: NOW,
    });
    assert.deepEqual(actualAll, expectedAll);
    assert.ok(!actualAll.includes('imm_playing'));
    assert.ok(!actualAll.includes('imm_starred'));
    assert.ok(!actualAll.includes('imp_1'));
    assert.ok(!actualAll.includes('imp_2'));
    assert.ok(!actualAll.includes('orphan_1'));
    assert.ok(!actualAll.includes('h24_started'));
    assert.ok(!actualAll.includes('h24_manual'));
    assert.ok(actualAll.includes('imm_played'));
    assert.ok(actualAll.includes('h24_old_played'));
    assert.ok(actualAll.includes('h24_auto_trim'));
    assert.ok(actualAll.includes('g_played_8d'));
    assert.ok(actualAll.includes('g_u3'));
    assert.ok(actualAll.includes('d30_old'));
    assert.ok(actualAll.includes('nev_3_played'));
    assert.ok(actualAll.includes('nev_4_auto'));

    // Every single-podcast subset matches legacy plan identically
    for (const pod of podcasts) {
      assert.deepEqual(
        planLibraryRetentionCleanup({
          podcasts: [pod],
          episodes,
          settings,
          currentlyPlayingEpisodeId: 'imm_playing',
          nowMs: NOW,
        }),
        legacyPlan([pod], 'imm_playing'),
        `single-show subset ${pod.id}`
      );
    }

    // Multi-show subset matches legacy plan identically
    const subset = [pod24hKeep1, pod30dAllUnplayed, podImported];
    assert.deepEqual(
      planLibraryRetentionCleanup({
        podcasts: subset,
        episodes,
        settings,
        currentlyPlayingEpisodeId: null,
        nowMs: NOW,
      }),
      legacyPlan(subset, null)
    );
  });

  it('store runRetentionCleanupAll runs single-pass and 304 Not Modified preserves scoped retention cleanup (F7)', () => {
    const storeSrc = fs.readFileSync(
      path.resolve(__dirname, '../../../src/store/usePineStore.ts'),
      'utf8'
    );
    const cleanupAllIdx = storeSrc.indexOf('runRetentionCleanupAll: async () => {');
    assert.ok(cleanupAllIdx > 0);
    const cleanupAllBody = storeSrc.slice(cleanupAllIdx, cleanupAllIdx + 1600);
    assert.equal(
      cleanupAllBody.includes('runRetentionCleanupForPodcast'),
      false,
      'runRetentionCleanupAll must use single-pass planRetentionCleanup instead of looping per show'
    );
    assert.ok(cleanupAllBody.includes('planRetentionCleanup('));

    const notModIdx = storeSrc.indexOf('if (res.notModified || !res.parsed) {');
    assert.ok(notModIdx > 0);
    const notModEnd = storeSrc.indexOf('return { newCount: 0 };\n          }', notModIdx);
    assert.ok(notModEnd > notModIdx);
    const notModBody = storeSrc.slice(notModIdx, notModEnd);
    assert.equal(
      notModBody.includes('runRetentionCleanupForPodcast(podcastId)'),
      true,
      '304 Not Modified branch must run scoped retention cleanup for time-based deletions'
    );
  });
});

describe('buildStableQueueEntries (stable Queue FlatList keys)', () => {
  it('uses episodeId as key for unique items and keeps later keys stable after an earlier removal', () => {
    const before = buildStableQueueEntries(['ep1', 'ep2', 'ep3', 'ep4']);
    assert.deepEqual(
      before.map((e) => e.key),
      ['ep1', 'ep2', 'ep3', 'ep4']
    );
    const after = buildStableQueueEntries(['ep2', 'ep3', 'ep4']);
    assert.deepEqual(
      after.map((e) => e.key),
      ['ep2', 'ep3', 'ep4']
    );
  });

  it('disambiguates duplicate episode IDs per-ID without shifting unrelated rows', () => {
    const entries = buildStableQueueEntries(['ep1', 'ep2', 'ep1', 'ep3', 'ep1']);
    assert.deepEqual(
      entries.map((e) => e.key),
      ['ep1', 'ep2', 'ep1#2', 'ep3', 'ep1#3']
    );
    const afterRemovingEp2 = buildStableQueueEntries(['ep1', 'ep1', 'ep3', 'ep1']);
    assert.deepEqual(
      afterRemovingEp2.map((e) => e.key),
      ['ep1', 'ep1#2', 'ep3', 'ep1#3']
    );
  });
});

describe('next episode: Play Next and queue order win (E45, UI-13)', () => {
  const lowPriority = makePodcast({ id: 'low', settings: { ...DEFAULT_PODCAST_SETTINGS, priority: 50 } });
  const topPriority = makePodcast({ id: 'top', settings: { ...DEFAULT_PODCAST_SETTINGS, priority: 1 } });
  const podcastsById = { low: lowPriority, top: topPriority };
  const episodes = [
    makeEpisode({ id: 'A', podcastId: 'low' }),
    makeEpisode({ id: 'X', podcastId: 'low' }),
    // Older, so newest first lists A, C, X (equal dates go by id), then B: the playlist's own
    // order then differs from the old queue's, where B comes first.
    makeEpisode({ id: 'B', podcastId: 'low', pubDate: NOW - MIN }),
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

  it('lets Priority Play order what comes after the current one in a smart playlist', () => {
    // A stays where it is; the upcoming part, with the new C and X, goes by priority (G5).
    // Equal priorities keep the playlist's own order, not the old queue's (round 5 I5).
    const result = resolveNextEpisode({ ...base, activePlaylist: smartPlaylist });
    assert.deepEqual(result.queueIds, ['A', 'C', 'X', 'B']);
    assert.equal(result.nextId, 'C');
    const fromTop = { ...base, currentEpisodeId: 'C', activePlaylist: smartPlaylist };
    assert.equal(resolveNextEpisode(fromTop).nextId, 'A');
  });

  it('advances a show queue by position, even with Priority Play (round 2 E1)', () => {
    const result = resolveNextEpisode({
      ...base,
      queueIds: ['A', 'B', 'C'],
      activePlaylist: undefined,
    });
    assert.equal(result.nextId, 'B');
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
    const appended: QueuePlacements = { playNext: new Set(), appended: new Set(['Y']) };
    assert.deepEqual(mergeRefreshedQueue(['A', 'B', 'Y'], ['A', 'B', 'C'], 'A', appended), [
      'A',
      'B',
      'C',
      'Y',
    ]);
    const playNext: QueuePlacements = { playNext: new Set(['X']), appended: new Set() };
    assert.deepEqual(mergeRefreshedQueue(['A', 'X'], ['B', 'C'], 'A', playNext), [
      'A',
      'X',
      'B',
      'C',
    ]);
  });

  it('pinning undoes a removal, and playing consumes the pin', () => {
    const removed = removeQueueEpisode(EMPTY_QUEUE_EDITS, 'X');
    const pinned = pinQueueEpisode(removed, 'X');
    assert.deepEqual(pinned, { pinnedIds: ['X'], appendedIds: [], removedIds: [] });
    assert.deepEqual(consumePinnedEpisode(pinned, 'X'), EMPTY_QUEUE_EDITS);
  });
});

describe('continuous play from a show (1.0.2)', () => {
  const podcastsById = {
    show: makePodcast({ id: 'show' }),
    other: makePodcast({ id: 'other', settings: { ...DEFAULT_PODCAST_SETTINGS, priority: 50 } }),
    top: makePodcast({ id: 'top', settings: { ...DEFAULT_PODCAST_SETTINGS, priority: 1 } }),
  };
  // Newest first, as Unplayed sorts: OP and S1 are played, S2 is the current episode.
  const episodes = [
    makeEpisode({ id: 'OP', podcastId: 'other', pubDate: NOW, isPlayed: true }),
    makeEpisode({ id: 'S1', podcastId: 'show', pubDate: NOW - 1 * MIN, isPlayed: true }),
    makeEpisode({ id: 'S2', podcastId: 'show', pubDate: NOW - 2 * MIN }),
    makeEpisode({ id: 'O1', podcastId: 'other', pubDate: NOW - 3 * MIN }),
    makeEpisode({ id: 'O2', podcastId: 'other', pubDate: NOW - 4 * MIN }),
    makeEpisode({ id: 'T1', podcastId: 'top', pubDate: NOW - 5 * MIN }),
  ];
  const showOnly = episodes.filter((ep) => ep.podcastId === 'show');
  const playlists = createBuiltInPlaylists();
  const fromShow: ContinuationContext = { playlists };
  // The show's queue ends with the current episode.
  const exhausted: NextEpisodeInput = {
    currentEpisodeId: 'S2',
    queueIds: ['S1', 'S2'],
    queueEdits: EMPTY_QUEUE_EDITS,
    activePlaylist: undefined,
    episodes,
    podcastsById,
    priorityPlay: false,
    allowLoop: false,
    nowMs: NOW,
  };
  // The snapshot is appended after the show's queue, which keeps the history.
  const withSnapshot = ['S1', 'S2', 'O1', 'O2', 'T1'];

  it('plays the next episode of the show while the show has one', () => {
    const s3 = makeEpisode({ id: 'S3', podcastId: 'show', pubDate: NOW - 6 * MIN });
    const result = resolveContinuousNext(
      { ...exhausted, queueIds: ['S1', 'S2', 'S3'], episodes: [...episodes, s3] },
      fromShow
    );
    assert.equal(result.nextId, 'S3');
    assert.equal(result.source, undefined);
  });

  it('moves on to an Unplayed snapshot without switching the active playlist', () => {
    // Exactly these keys: no playlist id, so the session stays in show context.
    assert.deepEqual(resolveContinuousNext(exhausted, fromShow), {
      nextId: 'O1',
      queueIds: withSnapshot,
      looped: false,
      source: 'unplayed_fallback',
      appendedIds: ['O1', 'O2', 'T1'],
    });
  });

  it('appends what is new in Unplayed once the snapshot runs out', () => {
    const later = [
      ...episodes.map((ep) => ({ ...ep, isPlayed: ep.id !== 'T1' })),
      makeEpisode({ id: 'N1', podcastId: 'other', pubDate: NOW - 9 * MIN }),
    ];
    const result = resolveContinuousNext(
      { ...exhausted, currentEpisodeId: 'T1', queueIds: withSnapshot, episodes: later },
      fromShow
    );
    assert.deepEqual(result, {
      nextId: 'N1',
      queueIds: [...withSnapshot, 'N1'],
      looped: false,
      source: 'unplayed_fallback',
      appendedIds: ['N1'],
    });
  });

  it('prefers Unplayed over Loop Lists: new episodes come before repeats', () => {
    const result = resolveContinuousNext({ ...exhausted, allowLoop: true }, fromShow);
    assert.equal(result.nextId, 'O1');
    assert.equal(result.looped, false);
    assert.equal(result.source, 'unplayed_fallback');
  });

  it('loops to the start of the show when Unplayed holds only the current episode', () => {
    const result = resolveContinuousNext(
      { ...exhausted, episodes: showOnly, allowLoop: true },
      fromShow
    );
    assert.deepEqual(result, { nextId: 'S1', queueIds: ['S1', 'S2'], looped: true });
  });

  it('stops when Unplayed holds only the current episode and looping is not allowed', () => {
    const result = resolveContinuousNext({ ...exhausted, episodes: showOnly }, fromShow);
    assert.equal(result.nextId, null);
    assert.equal(result.source, undefined);
  });

  it('leaves an active playlist alone: its end is not a show running out', () => {
    const downloaded = playlists.find((pl) => pl.id === 'pl_downloaded');
    const result = resolveContinuousNext({ ...exhausted, activePlaylist: downloaded }, fromShow);
    assert.equal(result.nextId, null);
    assert.equal(result.source, undefined);
  });

  it('skips an episode the user removed from the queue', () => {
    const result = resolveContinuousNext(
      { ...exhausted, queueEdits: removeQueueEpisode(EMPTY_QUEUE_EDITS, 'O1') },
      fromShow
    );
    assert.equal(result.nextId, 'O2');
    assert.deepEqual(result.queueIds, ['S1', 'S2', 'O2', 'T1']);
  });

  it('does not continue an Archive stream into Unplayed: it belongs to no show', () => {
    const stream = makeEpisode({
      id: 'archive:k',
      podcastId: ARCHIVE_PLAYBACK_PODCAST_ID,
      isArchived: true,
    });
    const result = resolveContinuousNext(
      {
        ...exhausted,
        currentEpisodeId: stream.id,
        queueIds: [stream.id],
        episodes: [...episodes, stream],
      },
      fromShow
    );
    assert.equal(result.nextId, null);
  });

  it('lets Priority Play order the Unplayed snapshot, and its top plays first', () => {
    const result = resolveContinuousNext({ ...exhausted, priorityPlay: true }, fromShow);
    assert.equal(result.nextId, 'T1');
    assert.deepEqual(result.queueIds, ['S1', 'S2', 'T1', 'O1', 'O2']);
  });

  it('skips played and archived episodes of a manual Unplayed and keeps its order', () => {
    const gone = makeEpisode({ id: 'AR', podcastId: 'other', isArchived: true });
    const manualUnplayed: Playlist = {
      ...makeManualPlaylist(['OP', 'AR', 'O2', 'T1', 'O1']),
      id: UNPLAYED_PLAYLIST_ID,
    };
    const result = resolveContinuousNext(
      { ...exhausted, episodes: [...episodes, gone], priorityPlay: true },
      { playlists: [manualUnplayed] }
    );
    assert.equal(result.nextId, 'O2');
    assert.deepEqual(result.queueIds, ['S1', 'S2', 'O2', 'T1', 'O1']);
  });

  it('still plays a Play Next episode first', () => {
    const result = resolveContinuousNext(
      {
        ...exhausted,
        queueIds: ['S1', 'S2', 'O2'],
        queueEdits: pinQueueEpisode(EMPTY_QUEUE_EDITS, 'O2'),
        priorityPlay: true,
        allowLoop: true,
      },
      fromShow
    );
    assert.equal(result.nextId, 'O2');
    assert.equal(result.source, undefined);
  });

  it('never offers a played episode, even the newest one', () => {
    const result = resolveContinuousNext(exhausted, fromShow);
    const appended = result.queueIds.slice(exhausted.queueIds.length);
    const playedIds = episodes.filter((ep) => ep.isPlayed).map((ep) => ep.id);
    assert.deepEqual(playedIds, ['OP', 'S1']);
    for (const id of playedIds) assert.equal(appended.includes(id), false);
    assert.notEqual(result.nextId, 'OP');
  });

  it('stops when the Unplayed playlist was deleted', () => {
    const withoutUnplayed = playlists.filter((pl) => pl.id !== UNPLAYED_PLAYLIST_ID);
    const result = resolveContinuousNext(exhausted, { playlists: withoutUnplayed });
    assert.equal(result.nextId, null);
  });

  it('drops stale pins on the handoff but keeps removals', () => {
    const edits = removeQueueEpisode(pinQueueEpisode(EMPTY_QUEUE_EDITS, 'P'), 'R');
    assert.deepEqual(dropQueuePins(edits), { pinnedIds: [], appendedIds: [], removedIds: ['R'] });
    const noPins = removeQueueEpisode(EMPTY_QUEUE_EDITS, 'R');
    assert.equal(dropQueuePins(noPins), noPins);
  });
});

describe('traversal never ping-pongs or replays (round 2 E1)', () => {
  const MAX_STEPS = 12;
  const withPriority = (id: string, priority: number) =>
    makePodcast({ id, settings: { ...DEFAULT_PODCAST_SETTINGS, priority } });
  const podcastsById = {
    show: withPriority('show', priorityValueOf('last')),
    high: withPriority('high', priorityValueOf('top')),
    mid: withPriority('mid', priorityValueOf('medium')),
    low: withPriority('low', priorityValueOf('low')),
  };
  // Newest first, as Unplayed sorts: C, B, A, then the show's own S.
  const episodes = [
    makeEpisode({ id: 'C', podcastId: 'low', pubDate: NOW - 1 * MIN }),
    makeEpisode({ id: 'B', podcastId: 'mid', pubDate: NOW - 2 * MIN }),
    makeEpisode({ id: 'A', podcastId: 'high', pubDate: NOW - 3 * MIN }),
    makeEpisode({ id: 'S', podcastId: 'show', pubDate: NOW - 4 * MIN }),
  ];
  const playlists = createBuiltInPlaylists();
  const unplayed = playlists.find((pl) => pl.id === UNPLAYED_PLAYLIST_ID)!;
  const fromShow: NextEpisodeInput = {
    currentEpisodeId: 'S',
    queueIds: ['S'],
    queueEdits: EMPTY_QUEUE_EDITS,
    activePlaylist: undefined,
    episodes,
    podcastsById,
    priorityPlay: true,
    allowLoop: false,
    nowMs: NOW,
  };
  type Step = (
    input: NextEpisodeInput,
    passedIds: readonly string[]
  ) => { nextId: string | null; queueIds: string[] };
  const continuous: Step = (input, passedIds) =>
    resolveContinuousNext(input, { playlists, passedIds });
  const markPlayed = (eps: Episode[], ids: string[]) =>
    eps.map((ep) => (ids.includes(ep.id) ? { ...ep, isPlayed: true } : ep));

  /**
   * Repeated advances. `finish` marks each episode played first, as completion does; without
   * it, each step is a Next, which records the unplayed episode it passes (playNextEpisode).
   */
  function walk(first: NextEpisodeInput, step: Step, finish = false): string[] {
    const played: string[] = [];
    const passed: string[] = [];
    let input = first;
    for (let i = 0; i < MAX_STEPS; i++) {
      const before = finish
        ? { ...input, episodes: markPlayed(input.episodes, [input.currentEpisodeId]) }
        : input;
      if (!finish) passed.push(input.currentEpisodeId);
      const next = step(before, passed);
      if (!next.nextId) break;
      played.push(next.nextId);
      input = { ...before, currentEpisodeId: next.nextId, queueIds: next.queueIds };
    }
    return played;
  }

  it('reaches A, B and C by priority from a show, then stops', () => {
    assert.deepEqual(walk(fromShow, continuous), ['A', 'B', 'C']);
  });

  it('stops after two episodes with Priority Play and Loop Lists off', () => {
    const two = episodes.filter((ep) => ep.id === 'S' || ep.id === 'C');
    assert.deepEqual(walk({ ...fromShow, episodes: two, priorityPlay: false }, continuous), ['C']);
  });

  it('skips an episode played or archived after it was queued', () => {
    const queued = { ...fromShow, queueIds: ['S', 'A', 'B', 'C'], priorityPlay: false };
    const played = markPlayed(episodes, ['A']);
    assert.equal(resolveNextEpisode({ ...queued, episodes: played }).nextId, 'B');
    const archived = episodes.map((ep) => (ep.id === 'A' ? { ...ep, isArchived: true } : ep));
    assert.equal(resolveNextEpisode({ ...queued, episodes: archived }).nextId, 'B');
  });

  it('still plays a pinned episode, and a manual playlist entry, that was played', () => {
    const queued = {
      ...fromShow,
      queueIds: ['S', 'A', 'B', 'C'],
      priorityPlay: false,
      episodes: markPlayed(episodes, ['A']),
    };
    const pinned = pinQueueEpisode(EMPTY_QUEUE_EDITS, 'A');
    assert.equal(resolveNextEpisode({ ...queued, queueEdits: pinned }).nextId, 'A');
    const manual = makeManualPlaylist(['S', 'A', 'B', 'C']);
    assert.equal(resolveNextEpisode({ ...queued, activePlaylist: manual }).nextId, 'A');
  });

  it('keeps a manual Unplayed order across several fallback selections', () => {
    const manual = (ids: string[]): Playlist => ({
      ...makeManualPlaylist(ids),
      id: UNPLAYED_PLAYLIST_ID,
    });
    // The list grows after the first pick, so the fallback runs twice.
    let steps = 0;
    const growing: Step = (input, passedIds) =>
      resolveContinuousNext(input, {
        playlists: [steps++ === 0 ? manual(['B']) : manual(['C', 'B', 'A'])],
        passedIds,
      });
    assert.deepEqual(walk(fromShow, growing, true), ['B', 'C', 'A']);
  });

  it('does not ping-pong in a smart playlist with Priority Play, and reaches every entry', () => {
    const inPlaylist = (input: NextEpisodeInput) => resolveNextEpisode(input);
    // playPlaylist queues a smart list in priority order and starts at its top (round 2 E9).
    const queueIds = orderPlaylistQueue(unplayed, episodes, podcastsById, true).map((ep) => ep.id);
    assert.deepEqual(queueIds, ['A', 'B', 'C', 'S']);
    const start: NextEpisodeInput = {
      ...fromShow,
      currentEpisodeId: 'A',
      queueIds,
      activePlaylist: unplayed,
    };
    assert.deepEqual(walk(start, inPlaylist), ['B', 'C', 'S']);
    assert.deepEqual(walk(start, inPlaylist, true), ['B', 'C', 'S']);
  });

  it('keeps list order in a smart playlist without Priority Play', () => {
    const queueIds = orderPlaylistQueue(unplayed, episodes, podcastsById, false).map((ep) => ep.id);
    assert.deepEqual(queueIds, ['C', 'B', 'A', 'S']);
    const start: NextEpisodeInput = {
      ...fromShow,
      currentEpisodeId: 'C',
      queueIds,
      activePlaylist: unplayed,
      priorityPlay: false,
    };
    assert.deepEqual(walk(start, (input) => resolveNextEpisode(input)), ['B', 'A', 'S']);
    // A manual playlist keeps its order even with Priority Play on.
    const manual = makeManualPlaylist(['C', 'B', 'A', 'S']);
    const manualOrder = orderPlaylistQueue(manual, episodes, podcastsById, true).map((ep) => ep.id);
    assert.deepEqual(manualOrder, ['C', 'B', 'A', 'S']);
  });
});

describe('completion yields to the listener (round 2 E2, E3)', () => {
  const marks: CompletionMarks = { generation: 3, playRequest: 7, listenerAction: 11 };
  const finished = {
    episodeId: 'E',
    currentEpisodeId: 'E',
    playLoadingAtEnd: false,
    atEnd: marks,
    now: marks,
  };

  it('advances when nothing happened since the episode ended', () => {
    assert.equal(completionMayAdvance(finished), true);
  });

  it('does not advance over a tap still loading when the episode ended', () => {
    assert.equal(completionMayAdvance({ ...finished, playLoadingAtEnd: true }), false);
  });

  it('does not advance over a seek, pause, resume, clip or sleep-timer pause', () => {
    const now = { ...marks, listenerAction: marks.listenerAction + 1 };
    assert.equal(completionMayAdvance({ ...finished, now }), false);
  });

  it('does not advance over a new play request or a new controller item', () => {
    const played = { ...marks, playRequest: marks.playRequest + 1 };
    assert.equal(completionMayAdvance({ ...finished, now: played }), false);
    const reloaded = { ...marks, generation: marks.generation + 1 };
    assert.equal(completionMayAdvance({ ...finished, now: reloaded }), false);
  });

  it('does not advance once another episode is current', () => {
    assert.equal(completionMayAdvance({ ...finished, currentEpisodeId: 'F' }), false);
  });
});

describe('retention shields what plays and loads (round 2 E4)', () => {
  const playback = ['CUR', null, 'LOADING', 'CUR'];

  it('keeps the current and the loading episode by default', () => {
    assert.deepEqual(retentionShieldIds(undefined, playback), ['CUR', 'LOADING']);
  });

  it('keeps exactly the episodes asked for', () => {
    assert.deepEqual(retentionShieldIds('ONE', playback), ['ONE']);
    assert.deepEqual(retentionShieldIds(['A', 'B', 'A'], playback), ['A', 'B']);
  });

  it('keeps nothing for null', () => {
    assert.deepEqual(retentionShieldIds(null, playback), []);
  });
});

describe('Loop Lists replays the whole list (round 3 G2)', () => {
  const ids = ['A', 'B', 'C'];
  const played = ids.map((id) => makeEpisode({ id, isPlayed: true }));
  const looping: NextEpisodeInput = {
    currentEpisodeId: 'A',
    queueIds: ids,
    queueEdits: EMPTY_QUEUE_EDITS,
    activePlaylist: undefined,
    episodes: played,
    podcastsById: { pod_1: makePodcast() },
    priorityPlay: false,
    allowLoop: true,
    nowMs: NOW,
  };
  /** Steps of a list whose every entry was played in its first pass. */
  function loopWalk(input: NextEpisodeInput, steps: number): string[] {
    const out: string[] = [];
    let current = input.currentEpisodeId;
    for (let i = 0; i < steps; i++) {
      const next = resolveNextEpisode({ ...input, currentEpisodeId: current });
      if (!next.nextId) break;
      out.push(next.nextId);
      current = next.nextId;
    }
    return out;
  }

  it('goes on by position after a wrap instead of repeating one episode', () => {
    assert.deepEqual(loopWalk(looping, 4), ['B', 'C', 'A', 'B']);
    assert.equal(resolveNextEpisode(looping).looped, true);
  });

  it('skips an archived entry, an Archive stream and a removed entry', () => {
    // Played, so only the loop pass could pick it, and only its podcast marks it as a stream.
    const stream = makeEpisode({
      id: 'archive:k',
      podcastId: ARCHIVE_PLAYBACK_PODCAST_ID,
      isPlayed: true,
    });
    const withGone = {
      ...looping,
      queueIds: ['G', 'A', 'B', stream.id, 'C'],
      episodes: [...played, makeEpisode({ id: 'G', isPlayed: true, isArchived: true }), stream],
      queueEdits: removeQueueEpisode(EMPTY_QUEUE_EDITS, 'B'),
    };
    // A skips the removed B and the stream; C wraps past the archived G at the start.
    assert.deepEqual(loopWalk(withGone, 3), ['C', 'A', 'C']);
  });
});

describe('a smart queue keeps its order around the current one (round 3 G5)', () => {
  const withPriority = (id: string, priority: number) =>
    makePodcast({ id, settings: { ...DEFAULT_PODCAST_SETTINGS, priority } });
  const podcastsById = {
    high: withPriority('high', priorityValueOf('top')),
    mid: withPriority('mid', priorityValueOf('medium')),
    low: withPriority('low', priorityValueOf('low')),
  };
  const episodes = [
    makeEpisode({ id: 'L2', podcastId: 'low', pubDate: NOW - 1 * MIN }),
    makeEpisode({ id: 'M1', podcastId: 'mid', pubDate: NOW - 2 * MIN }),
    makeEpisode({ id: 'L1', podcastId: 'low', pubDate: NOW - 3 * MIN }),
    makeEpisode({ id: 'H1', podcastId: 'high', pubDate: NOW - 4 * MIN }),
  ];
  const unplayed = createBuiltInPlaylists().find((pl) => pl.id === UNPLAYED_PLAYLIST_ID)!;
  const smart: NextEpisodeInput = {
    currentEpisodeId: 'H1',
    queueIds: ['H1', 'M1', 'L2', 'L1'],
    queueEdits: EMPTY_QUEUE_EDITS,
    activePlaylist: unplayed,
    episodes,
    podcastsById,
    priorityPlay: true,
    allowLoop: false,
    nowMs: NOW,
  };

  it('keeps a Play Next item where it played once its pin is used up', () => {
    // L2 was pinned right after the played H1; it plays now and its pin is consumed.
    const result = resolveNextEpisode({
      ...smart,
      currentEpisodeId: 'L2',
      queueIds: ['H1', 'L2', 'M1', 'L1'],
      episodes: episodes.map((ep) => (ep.id === 'H1' ? { ...ep, isPlayed: true } : ep)),
    });
    assert.deepEqual(result.queueIds, ['H1', 'L2', 'M1', 'L1']);
    assert.equal(result.nextId, 'M1');
  });

  it('does not bring back a skipped entry when the current one finishes', () => {
    // H1 was skipped; M1 finished and left Unplayed, yet it stays the anchor.
    const result = resolveNextEpisode({
      ...smart,
      currentEpisodeId: 'M1',
      episodes: episodes.map((ep) => (ep.id === 'M1' ? { ...ep, isPlayed: true } : ep)),
    });
    assert.deepEqual(result.queueIds, ['H1', 'M1', 'L2', 'L1']);
    assert.equal(result.nextId, 'L2');
  });

  it('starts a tapped row at its place; higher levels before it play right after it (P8)', () => {
    const plan = planPlaylistStart({
      playlist: unplayed,
      list: episodes,
      podcastsById,
      priorityPlay: true,
      startEpisodeId: 'L1',
      inLibrary: () => true,
    });
    // Priority order is H1, M1, L2, L1: L2 shares L1's level, so it counts as passed.
    assert.deepEqual(plan, { startId: 'L1', queueIds: ['L2', 'L1', 'H1', 'M1'] });
    const fromTapped = { ...smart, currentEpisodeId: 'L1', queueIds: plan!.queueIds };
    assert.equal(resolveNextEpisode(fromTapped).nextId, 'H1');
  });

  it('starts at the top unplayed entry; a manual playlist starts at its first', () => {
    const plan = (playlist: Playlist) =>
      planPlaylistStart({
        playlist,
        list: episodes,
        podcastsById,
        priorityPlay: true,
        inLibrary: () => true,
      });
    assert.deepEqual(plan(unplayed), { startId: 'H1', queueIds: ['H1', 'M1', 'L2', 'L1'] });
    const manual = makeManualPlaylist(['L2', 'M1', 'L1', 'H1']);
    assert.deepEqual(plan(manual), { startId: 'L2', queueIds: ['L2', 'M1', 'L1', 'H1'] });
  });
});

describe('the Unplayed fallback leaves out only what the listener passed (round 3 G6)', () => {
  // A show sorted newest first, started at A3 in its middle.
  const showEpisodes = [5, 4, 3, 2, 1].map((n) =>
    makeEpisode({ id: `A${n}`, podcastId: 'show', pubDate: NOW - (10 - n) * MIN })
  );
  const podcastsById = { show: makePodcast({ id: 'show' }) };
  const context = { playlists: createBuiltInPlaylists() };
  const atEnd: NextEpisodeInput = {
    currentEpisodeId: 'A1',
    queueIds: ['A5', 'A4', 'A3', 'A2', 'A1'],
    queueEdits: EMPTY_QUEUE_EDITS,
    activePlaylist: undefined,
    episodes: showEpisodes.map((ep) =>
      ['A3', 'A2', 'A1'].includes(ep.id) ? { ...ep, isPlayed: true } : ep
    ),
    podcastsById,
    priorityPlay: false,
    allowLoop: false,
    nowMs: NOW,
  };

  it('plays the newer episodes the run never reached, each id once in the queue', () => {
    const result = resolveContinuousNext(atEnd, context);
    assert.equal(result.nextId, 'A5');
    assert.deepEqual(result.queueIds, ['A3', 'A2', 'A1', 'A5', 'A4']);
    assert.equal(new Set(result.queueIds).size, result.queueIds.length);
  });

  it('leaves out an episode the listener passed with Next', () => {
    const result = resolveContinuousNext(atEnd, { ...context, passedIds: ['A5'] });
    assert.equal(result.nextId, 'A4');
  });

  it('plays the queue first when the current episode is not in it', () => {
    const fromArchive = makeEpisode({ id: 'X', podcastId: 'show', isArchived: true });
    const result = resolveContinuousNext(
      {
        ...atEnd,
        currentEpisodeId: 'X',
        queueIds: ['A2', 'A1'],
        episodes: [...showEpisodes, fromArchive],
      },
      context
    );
    assert.equal(result.nextId, 'A2');
    assert.equal(result.source, undefined);
  });
});

describe('Next with no current episode, and duplicate ids (round 3 G9, G10)', () => {
  const base: NextEpisodeInput = {
    currentEpisodeId: '',
    queueIds: ['P', 'R', 'A'],
    queueEdits: EMPTY_QUEUE_EDITS,
    activePlaylist: undefined,
    episodes: [
      makeEpisode({ id: 'P', isPlayed: true }),
      makeEpisode({ id: 'R', isArchived: true }),
      makeEpisode({ id: 'A' }),
      makeEpisode({ id: 'B' }),
    ],
    podcastsById: { pod_1: makePodcast() },
    priorityPlay: false,
    allowLoop: false,
    nowMs: NOW,
  };

  it('picks the first eligible entry of the queue', () => {
    const result = resolveNextEpisode(base);
    assert.equal(result.nextId, 'A');
    assert.equal(result.queueIds.includes(''), false);
  });

  it('keeps the first of a repeated id, so Next cannot bounce between two entries', () => {
    const manual = {
      ...base,
      activePlaylist: makeManualPlaylist(['A', 'B']),
      queueIds: ['A', 'B', 'A', 'B'],
    };
    const fromA = resolveNextEpisode({ ...manual, currentEpisodeId: 'A' });
    assert.deepEqual(fromA.queueIds, ['A', 'B']);
    assert.equal(fromA.nextId, 'B');
    assert.equal(resolveNextEpisode({ ...manual, currentEpisodeId: 'B' }).nextId, null);
  });
});

describe('one cleanup per completion, and a re-check before an advance (round 3 G3, G4)', () => {
  it('shields what plays and loads at cleanup time, and the next one after an advance', () => {
    const shield = (outcome: CompletionOutcome, currentId: string, pendingId: string | null) =>
      completionRetentionShield({ outcome, currentId, pendingId, nextId: 'N', queueIds: [] });
    // The advance committed: the finished F is neither current nor loading, so it may go.
    assert.deepEqual(shield('advance', 'N', null), ['N']);
    assert.deepEqual(shield('advance', 'T', 'P'), ['T', 'P', 'N']);
    // The listener restarted F while the advance loaded: F plays, so its file stays (H1).
    assert.deepEqual(shield('advance', 'F', null), ['F', 'N']);
    assert.deepEqual(shield('stop', 'F', 'P'), ['F', 'P']);
    assert.deepEqual(shield('yield', 'F', 'P'), ['F', 'P']);
  });

  const next = makeEpisode({ id: 'N' });
  const wanted = {
    listenerActed: false,
    continuousPlay: true,
    sleepTimerExpired: false,
    episodeEndTimerArmed: false,
    next,
    showSubscribed: true,
    removed: false,
    fromFallback: false,
    placedByListener: false,
    looped: false,
    loopLists: true,
    playlist: undefined,
    nowMs: NOW,
  };

  it('starts the next episode only while nothing says otherwise', () => {
    assert.equal(advanceStillWanted(wanted), true);
    assert.equal(advanceStillWanted({ ...wanted, listenerActed: true }), false);
    assert.equal(advanceStillWanted({ ...wanted, continuousPlay: false }), false);
    assert.equal(advanceStillWanted({ ...wanted, next: undefined }), false);
    assert.equal(advanceStillWanted({ ...wanted, showSubscribed: false }), false);
    assert.equal(advanceStillWanted({ ...wanted, removed: true }), false);
  });

  it('replays a played or archived one only when placed by the listener or looped', () => {
    const playedNext = { ...wanted, next: { ...next, isPlayed: true } };
    const archivedNext = { ...wanted, next: { ...next, isArchived: true } };
    assert.equal(advanceStillWanted(playedNext), false);
    assert.equal(advanceStillWanted({ ...playedNext, looped: true }), true);
    assert.equal(advanceStillWanted({ ...playedNext, placedByListener: true }), true);
    assert.equal(advanceStillWanted({ ...archivedNext, looped: true }), false);
    assert.equal(advanceStillWanted({ ...archivedNext, placedByListener: true }), true);
  });

  it('commits a queue without what left the library or was removed during the load', () => {
    const live = new Set(['A', 'B', 'C']);
    assert.deepEqual(keepLiveQueueIds(['A', 'B', 'C', 'D'], 'B', live, ['C']), ['A', 'B']);
    assert.deepEqual(keepLiveQueueIds(['A', 'B'], 'B', new Set(['A']), ['B']), ['A', 'B']);
  });
});

describe('store wiring for completion (round 3 G1, G3, G6, G8)', () => {
  const storeSrc = fs.readFileSync(
    path.join(path.resolve(__dirname, '../../..'), 'src/store/usePineStore.ts'),
    'utf8'
  );
  const sliceFrom = (marker: string, length: number) => {
    const at = storeSrc.indexOf(marker);
    assert.ok(at !== -1, `${marker} must exist`);
    return storeSrc.slice(at, at + length);
  };

  it('Skip Outro pauses as the app, so its paused status is not an external pause', () => {
    const outro = sliceFrom('skipOutroSeconds: effectiveRules.skipOutroSeconds,\n', 700);
    const marked = outro.indexOf('lastStatusPlaying = false;');
    const stored = outro.indexOf('isPlaying: false');
    const paused = outro.indexOf('audioController.pause();');
    assert.ok(marked !== -1 && stored !== -1 && marked < paused && stored < paused);
    const status = { isLoaded: true, isBuffering: false, isPlaying: false, didJustFinish: false };
    const classify = (before: boolean) =>
      classifyExternalTransition({ previousStatusPlaying: before, status, storeIsPlaying: before });
    // Now the store and the last status already say paused.
    assert.equal(classify(false), 'none');
    // Before, the same status read as the listener's pause and cancelled the advance.
    assert.equal(classify(true), 'external_pause');
  });

  it('marks the episode played without a cleanup, then cleans up once', () => {
    const finished = sliceFrom('const recordEpisodeFinished = async', 800);
    assert.ok(finished.includes('.setEpisodePlayed(episode.id, true, {'));
    assert.ok(finished.includes('skipRetention: true'));
    // The completion's own mark is not the listener's action (round 5 I3).
    assert.ok(finished.includes("trigger: 'finished'"));
    const completion = sliceFrom('const handleEpisodeCompleted = async', 3000);
    assert.equal(`${finished}${completion}`.includes('runRetentionCleanupForPodcast'), false);
  });

  it('records an unplayed episode passed with Next, and a new queue starts a new run', () => {
    const next = sliceFrom('playNextEpisode: async', 600);
    assert.ok(next.includes('rememberRunIds(passedEpisodeIds, [current.id]);'));
    const newRun = 'if (!options?.keepQueueEdits) {\n        passedEpisodeIds.clear();';
    assert.ok(storeSrc.includes(newRun));
  });

  it('keeps a native error from a status until the next play, resume, load or recovery', () => {
    const sticky = sliceFrom('if (status.error) {', 400);
    assert.ok(sticky.includes('stickyPlaybackError = true;'));
    assert.ok(sticky.includes('streamRecovered(streamErrorMark, status)'));
  });
});

describe('a refresh keeps the listener placements apart (round 4 H4, H5)', () => {
  const none: QueuePlacements = { playNext: new Set(), appended: new Set() };
  const placements = (playNext: string[], appended: string[]): QueuePlacements => ({
    playNext: new Set(playNext),
    appended: new Set(appended),
  });

  it('drops an upcoming entry that left the playlist, but never the history', () => {
    // H left the playlist after it played; B left it before it played.
    const merged = mergeRefreshedQueue(['H', 'A', 'B', 'C'], ['A', 'C', 'D'], 'A', none);
    assert.deepEqual(merged, ['H', 'A', 'C', 'D']);
  });

  it('keeps Play Next after the current episode and Add to Queue at the end (A, N, Z)', () => {
    let edits = recordQueueEditAction(EMPTY_QUEUE_EDITS, { kind: 'play_next', episodeId: 'N' });
    edits = recordQueueEditAction(edits, { kind: 'add_to_end', episodeId: 'Z' });
    assert.deepEqual(edits, { pinnedIds: ['N'], appendedIds: ['Z'], removedIds: [] });
    const queue = ['A', 'N', 'B', 'C', 'Z'];
    const merged = mergeRefreshedQueue(queue, ['A', 'B', 'C', 'D'], 'A', placements(['N'], ['Z']));
    assert.deepEqual(merged, ['A', 'N', 'B', 'C', 'D', 'Z']);
  });

  it('keeps a lone Add to Queue item at the end, not right after the current one', () => {
    const merged = mergeRefreshedQueue(['A', 'Z'], ['A', 'B'], 'A', placements([], ['Z']));
    assert.deepEqual(merged, ['A', 'B', 'Z']);
  });

  it('lets the latest placement win, and consuming or removing clears either kind', () => {
    const appended = appendQueueEpisode(pinQueueEpisode(EMPTY_QUEUE_EDITS, 'X'), 'X');
    assert.deepEqual(appended, { pinnedIds: [], appendedIds: ['X'], removedIds: [] });
    assert.equal(isPlacedByListener(appended, 'X'), true);
    assert.deepEqual(consumePinnedEpisode(appended, 'X'), EMPTY_QUEUE_EDITS);
    assert.deepEqual(removeQueueEpisode(appended, 'X'), {
      pinnedIds: [],
      appendedIds: [],
      removedIds: ['X'],
    });
  });

  it('restores Add to Queue items, and a Play Next of the same id wins', () => {
    const known = new Set(['N', 'Z', 'R']);
    const raw = { pinnedIds: ['N'], appendedIds: ['Z', 'N'], removedIds: ['R', 'Z'] };
    assert.deepEqual(sanitizeQueueEdits(raw, known), {
      pinnedIds: ['N'],
      appendedIds: ['Z'],
      removedIds: ['R'],
    });
  });

  it('plays a played Add to Queue item in a smart playlist: the listener placed it', () => {
    const smart: Playlist = {
      ...makeManualPlaylist([]),
      id: 'pl_smart',
      isSmart: true,
      sortOrder: 'newest_first',
      rules: { ...DEFAULT_SMART_RULES },
    };
    const result = resolveNextEpisode({
      currentEpisodeId: 'A',
      queueIds: ['A', 'Z'],
      queueEdits: appendQueueEpisode(EMPTY_QUEUE_EDITS, 'Z'),
      activePlaylist: smart,
      episodes: [makeEpisode({ id: 'A' }), makeEpisode({ id: 'Z', isPlayed: true })],
      podcastsById: { pod_1: makePodcast() },
      priorityPlay: true,
      allowLoop: false,
      nowMs: NOW,
    });
    assert.equal(result.nextId, 'Z');
  });
});

describe('advances check again before they commit (round 4 H2)', () => {
  const target = {
    next: makeEpisode({ id: 'N' }),
    showSubscribed: true,
    removed: false,
    fromFallback: false,
  };

  it('lets an explicit Next go on only while its target is there and the listener waits', () => {
    const waiting = { ...target, listenerActed: false };
    assert.equal(nextStillWanted(waiting), true);
    assert.equal(nextStillWanted({ ...waiting, listenerActed: true }), false);
    assert.equal(nextStillWanted({ ...waiting, removed: true }), false);
    assert.equal(nextStillWanted({ ...waiting, showSubscribed: false }), false);
    assert.equal(nextStillWanted({ ...waiting, next: undefined }), false);
  });

  const auto = {
    ...target,
    listenerActed: false,
    continuousPlay: true,
    sleepTimerExpired: false,
    episodeEndTimerArmed: false,
    placedByListener: false,
    looped: false,
    loopLists: true,
    playlist: undefined,
    nowMs: NOW,
  };

  it('stops an auto-advance when a duration sleep timer passed its deadline', () => {
    assert.equal(advanceStillWanted(auto), true);
    assert.equal(advanceStillWanted({ ...auto, sleepTimerExpired: true }), false);
  });

  it('replays a looped entry only while Loop Lists is still on', () => {
    const looped = { ...auto, looped: true, next: makeEpisode({ id: 'N', isPlayed: true }) };
    const loopListsOff = { ...looped, loopLists: false };
    assert.equal(advanceStillWanted(looped), true);
    assert.equal(advanceStillWanted(loopListsOff), false);
    assert.equal(advanceStillWanted({ ...loopListsOff, placedByListener: true }), false);
  });
});

describe('Skip Outro, stream recovery and queue edges (round 4 H3, H7, H10-H13)', () => {
  const settled = { isLoaded: true, isBuffering: false, didJustFinish: false };

  it('reads a playing status queued before Skip Outro paused as its echo, not a resume', () => {
    const playing = { ...settled, isPlaying: true };
    const classify = (selfPausePending: boolean) =>
      classifyExternalTransition({
        previousStatusPlaying: false,
        status: playing,
        storeIsPlaying: false,
        selfPausePending,
      });
    assert.equal(classify(false), 'external_resume');
    assert.equal(classify(true), 'none');
    assert.equal(selfPauseSettled({ ...settled, isPlaying: false }), true);
    assert.equal(selfPauseSettled(playing), false);
    assert.equal(selfPauseSettled({ ...settled, isPlaying: false, isBuffering: true }), false);
  });

  it('clears a stream error once the same item plays on past it, error-free', () => {
    const mark = { generation: 5, positionMs: 1000 };
    const status = { generation: 5, isPlaying: true, positionMs: 1500, error: null };
    assert.equal(streamRecovered(mark, status), true);
    assert.equal(streamRecovered(null, status), false);
    assert.equal(streamRecovered(mark, { ...status, positionMs: 1000 }), false);
    assert.equal(streamRecovered(mark, { ...status, generation: 6 }), false);
    assert.equal(streamRecovered(mark, { ...status, isPlaying: false }), false);
    assert.equal(streamRecovered(mark, { ...status, error: 'Stalled' }), false);
  });

  it('queues an archived started episode at its place, so next is next by position', () => {
    const podcast = makePodcast();
    const sorted = [
      makeEpisode({ id: 'E3', pubDate: NOW - 1 * MIN }),
      makeEpisode({ id: 'E2', pubDate: NOW - 2 * MIN, isArchived: true }),
      makeEpisode({ id: 'Old', pubDate: NOW - 3 * MIN, isArchived: true }),
      makeEpisode({ id: 'E1', pubDate: NOW - 4 * MIN }),
    ];
    const queueIds = buildShowQueueIds(sorted, 'E2', buildBacklogIndex([podcast], sorted));
    assert.deepEqual(queueIds, ['E3', 'E2', 'E1']);
    const next = resolveNextEpisode({
      currentEpisodeId: 'E2',
      queueIds,
      queueEdits: EMPTY_QUEUE_EDITS,
      activePlaylist: undefined,
      episodes: sorted,
      podcastsById: { pod_1: podcast },
      priorityPlay: false,
      allowLoop: false,
      nowMs: NOW,
    });
    assert.equal(next.nextId, 'E1');
  });

  it('plays a tapped row that left the playlist, with the playlist after it', () => {
    const plan = planPlaylistStart({
      playlist: makeManualPlaylist(['A', 'B']),
      list: [makeEpisode({ id: 'A' }), makeEpisode({ id: 'B' })],
      podcastsById: { pod_1: makePodcast() },
      priorityPlay: true,
      startEpisodeId: 'Left',
      inLibrary: () => true,
    });
    assert.deepEqual(plan, { startId: 'Left', queueIds: ['Left', 'A', 'B'] });
  });

  it('never loops back to a removed episode, not even the current one', () => {
    const result = resolveNextEpisode({
      currentEpisodeId: 'A',
      queueIds: ['A', 'B'],
      queueEdits: removeQueueEpisode(EMPTY_QUEUE_EDITS, 'A'),
      activePlaylist: undefined,
      episodes: [
        makeEpisode({ id: 'A', isPlayed: true }),
        makeEpisode({ id: 'B', isArchived: true }),
      ],
      podcastsById: { pod_1: makePodcast() },
      priorityPlay: false,
      allowLoop: true,
      nowMs: NOW,
    });
    assert.equal(result.nextId, null);
  });

  it('appends at most MAX_UNPLAYED_SNAPSHOT episodes from Unplayed', () => {
    const count = MAX_UNPLAYED_SNAPSHOT + 50;
    const unplayed = Array.from({ length: count }, (_, i) =>
      makeEpisode({ id: `U${i}`, pubDate: NOW - (i + 2) * MIN })
    );
    const current = makeEpisode({ id: 'C', pubDate: NOW - MIN, isPlayed: true });
    const result = resolveContinuousNext(
      {
        currentEpisodeId: 'C',
        queueIds: ['C'],
        queueEdits: EMPTY_QUEUE_EDITS,
        activePlaylist: undefined,
        episodes: [current, ...unplayed],
        podcastsById: { pod_1: makePodcast() },
        priorityPlay: false,
        allowLoop: false,
        nowMs: NOW,
      },
      { playlists: createBuiltInPlaylists() }
    );
    assert.equal(result.source, 'unplayed_fallback');
    assert.equal(result.queueIds.length, 1 + MAX_UNPLAYED_SNAPSHOT);
  });
});

describe('store wiring for round 4 (H1, H3, H6, H8, H9)', () => {
  const storeSrc = fs.readFileSync(
    path.join(path.resolve(__dirname, '../../..'), 'src/store/usePineStore.ts'),
    'utf8'
  );
  const sliceFrom = (marker: string, length: number) => {
    const at = storeSrc.indexOf(marker);
    assert.ok(at !== -1, `${marker} must exist`);
    return storeSrc.slice(at, at + length);
  };

  it('shields the next pick when the playing episode is marked played, and keeps its end', () => {
    // Only a completion moves the live position (round 6 I14).
    const marked = sliceFrom('if (played && isCurrent && mark.movesLivePosition)', 500);
    assert.ok(marked.includes('(episodeId, updated.positionMs, updated.durationMs)'));
    assert.ok(marked.includes('currentEpisodeShield(episodeId)'));
  });

  it('marks the generation Skip Outro paused itself', () => {
    const outro = sliceFrom('skipOutroSeconds: effectiveRules.skipOutroSeconds,\n', 700);
    assert.ok(outro.indexOf('selfPauseGen = status.generation;') < outro.indexOf('pause();'));
  });

  it('counts only the listener play requests in the play-intent mark', () => {
    assert.ok(storeSrc.includes("claimPlayRequest(reqId, options?.automatic ? 'automatic' : 'listener')"));
    const advance = sliceFrom('const advanceAfterCompletion = async', 600);
    assert.ok(advance.includes('automatic: true'));
    assert.ok(sliceFrom('playNextEpisode: async', 1400).includes('automatic: false'));
  });

  it('goes on with the advance when saving the finished episode fails', () => {
    const finished = sliceFrom('const recordEpisodeFinished = async', 800);
    const marking = ".catch(warnPlaybackFailure('Marking the finished episode played'))";
    assert.ok(finished.includes(marking));
  });
});

describe('the completion cleanup keeps the upcoming queue (round 5 I2)', () => {
  const shield = (outcome: CompletionOutcome, currentId: string | null, queueIds: string[]) =>
    completionRetentionShield({ outcome, currentId, pendingId: null, nextId: 'B', queueIds });

  it('keeps every entry after the current one, whatever the outcome', () => {
    // F finished; the advance to B was dropped, so F is still current and B still queued.
    assert.deepEqual(shield('yield', 'F', ['H', 'F', 'B', 'C']), ['F', 'B', 'C']);
    assert.deepEqual(shield('stop', 'F', ['H', 'F', 'B', 'C']), ['F', 'B', 'C']);
    // After an advance the history (with F) may go.
    assert.deepEqual(shield('advance', 'B', ['F', 'B', 'C']), ['B', 'C']);
  });

  it('keeps the whole queue when the current episode is not in it', () => {
    assert.deepEqual(shield('yield', null, ['B', 'C']), ['B', 'C']);
  });
});

describe('Play Next on the current one, Loop Lists, refresh order (round 5 I4, I5)', () => {
  const none: QueuePlacements = { playNext: new Set(), appended: new Set() };

  it('leaves the queue alone when Play Next targets the current episode', () => {
    const action: QueueEditAction = { kind: 'play_next', episodeId: 'B' };
    assert.deepEqual(applyQueueEditAction(['A', 'B', 'C'], 'B', action), ['A', 'B', 'C']);
    assert.deepEqual(applyQueueEditAction(['A', 'B', 'C'], 'A', action), ['A', 'B', 'C']);
    assert.deepEqual(applyQueueEditAction(['A', 'B', 'C'], 'A', { ...action, episodeId: 'C' }), [
      'A',
      'C',
      'B',
    ]);
  });

  it("puts app-picked entries in the playlist's order, so a manual reorder counts", () => {
    assert.deepEqual(mergeRefreshedQueue(['H', 'A', 'B', 'C'], ['C', 'B', 'A'], 'A', none), [
      'H',
      'A',
      'C',
      'B',
    ]);
  });

  it('keeps an upcoming entry that left the playlist only when the rule says so', () => {
    const keepsLeaver = (id: string) => id === 'B';
    assert.deepEqual(mergeRefreshedQueue(['A', 'B', 'C'], ['A', 'C'], 'A', none), ['A', 'C']);
    assert.deepEqual(mergeRefreshedQueue(['A', 'B', 'C'], ['A', 'C'], 'A', none, { keepsLeaver }), [
      'A',
      'C',
      'B',
    ]);
  });

  const unplayedSmart: Playlist = {
    ...makeManualPlaylist([]),
    id: 'pl_unplayed',
    isSmart: true,
    sortOrder: 'newest_first',
    rules: { ...DEFAULT_SMART_RULES },
  };
  // After a wrap the whole list is played again from A; N is new and unplayed.
  const wrapped: NextEpisodeInput = {
    currentEpisodeId: 'A',
    queueIds: ['A', 'B', 'C'],
    queueEdits: EMPTY_QUEUE_EDITS,
    activePlaylist: unplayedSmart,
    episodes: [
      makeEpisode({ id: 'A', isPlayed: true, pubDate: NOW - 3 * MIN }),
      makeEpisode({ id: 'B', isPlayed: true, pubDate: NOW - 1 * MIN }),
      makeEpisode({ id: 'C', isPlayed: true, pubDate: NOW - 2 * MIN }),
      makeEpisode({ id: 'N', pubDate: NOW }),
    ],
    podcastsById: { pod_1: makePodcast() },
    priorityPlay: true,
    allowLoop: false,
    nowMs: NOW,
  };

  it('keeps played entries while Loop Lists is on, so the list does not shrink to one', () => {
    assert.deepEqual(resolveNextEpisode(wrapped).queueIds, ['A', 'N']);
    const looping = resolveNextEpisode({ ...wrapped, loopLists: true });
    assert.deepEqual(looping.queueIds, ['A', 'N', 'B', 'C']);
    assert.equal(looping.nextId, 'N');
  });

  it('still drops a removed or archived entry with Loop Lists on', () => {
    const episodes = wrapped.episodes.map((ep) =>
      ep.id === 'C' ? { ...ep, isArchived: true } : ep
    );
    const input = { ...wrapped, loopLists: true, episodes };
    const removedB = { ...input, queueEdits: removeQueueEpisode(EMPTY_QUEUE_EDITS, 'B') };
    assert.deepEqual(resolveNextEpisode(input).queueIds, ['A', 'N', 'B']);
    assert.deepEqual(resolveNextEpisode(removedB).queueIds, ['A', 'N']);
  });
});

describe('one pending-play slot, owned by its request (round 5 I6)', () => {
  it('ignores a request that returned before it claimed a number', () => {
    const slot = new PendingPlaySlot();
    const older = slot.take(4, 5, 'A');
    const early = slot.take(5, 5, 'B');
    assert.equal(early, null);
    slot.release(early);
    assert.equal(slot.episodeId, 'A');
    slot.release(older);
    assert.equal(slot.isLoading, false);
  });

  it('keeps the pending load visible after a newer preflight is refused', () => {
    const slot = new PendingPlaySlot();
    const opening = slot.take(0, 1, 'current');
    const refused = slot.take(1, 2, 'refused');
    slot.release(refused);
    assert.equal(slot.episodeId, 'current');
    slot.release(opening);
    assert.equal(slot.hasRequest, false);
  });

  it('lets only the newest request free the slot', () => {
    const slot = new PendingPlaySlot();
    const older = slot.take(0, 1, 'A');
    const newer = slot.take(1, 2, 'B');
    slot.release(older);
    assert.equal(slot.episodeId, 'B');
    slot.release(newer);
    assert.equal(slot.episodeId, null);
  });
});

describe('Notes clips, played marks and clip ends (round 5 I7, I8, I9)', () => {
  const step = (armed: boolean, positionMs: number, isPlaying = true) =>
    clipBoundaryStep({ armed, clipEndMs: 60_000, positionMs, isPlaying });

  it('arms a clip end only once the player is inside the clip', () => {
    // A status from before the clip's seek, past the clip end: it cannot use the end up.
    assert.equal(step(false, 90_000), 'wait');
    assert.equal(step(false, 30_000), 'arm');
    assert.equal(step(true, 30_000), 'wait');
    assert.equal(step(true, 60_000), 'stop');
    assert.equal(step(true, 60_000, false), 'wait');
  });

  const noFeedDuration = { positionMs: 40 * MIN, durationMs: 0 };
  const liveAt = { livePositionMs: 41 * MIN, liveDurationMs: 42 * MIN, preservePosition: false };

  it('ends a completion at the player duration when the feed has none', () => {
    const mark = playedMarkPosition({ episode: noFeedDuration, ...liveAt, trigger: 'finished' });
    assert.deepEqual(mark, { positionMs: 42 * MIN, durationMs: 42 * MIN, movesLivePosition: true });
    assert.equal(resolveResumePositionMs({ ...mark, isPlayed: true }), 0);
  });

  it('leaves the player where it is on a manual mark (round 6 I14)', () => {
    const mark = playedMarkPosition({ episode: noFeedDuration, ...liveAt, trigger: 'manual' });
    assert.deepEqual(mark, { positionMs: 40 * MIN, durationMs: 0, movesLivePosition: false });
  });

  it('keeps the feed duration, and the listener position for a threshold mark', () => {
    const episode = { positionMs: 10 * MIN, durationMs: 30 * MIN };
    const live = { livePositionMs: 28 * MIN, liveDurationMs: 31 * MIN };
    const manual = playedMarkPosition({
      episode,
      ...live,
      preservePosition: false,
      trigger: 'manual',
    });
    const threshold = playedMarkPosition({
      episode,
      ...live,
      preservePosition: true,
      trigger: 'threshold',
    });
    assert.deepEqual(manual, {
      positionMs: 30 * MIN,
      durationMs: 30 * MIN,
      movesLivePosition: false,
    });
    assert.deepEqual(threshold, {
      positionMs: 28 * MIN,
      durationMs: 30 * MIN,
      movesLivePosition: false,
    });
  });

  it('treats a clip that stops at the episode end as the end of the episode', () => {
    assert.equal(clipEndsEpisode(30 * MIN - 2_000, 30 * MIN), true);
    assert.equal(clipEndsEpisode(20 * MIN, 30 * MIN), false);
    assert.equal(clipEndsEpisode(20 * MIN, 0), false);
  });

  it('ignores the finish that echoes such a clip stop, until the listener acts', () => {
    const stop = { generation: 7, listenerAction: 3, echoUntilMs: 30 * MIN };
    const at = (generation: number, listenerAction: number) =>
      echoesClipStop(stop, { generation, listenerAction, positionMs: 30 * MIN });
    assert.equal(at(7, 3), true);
    assert.equal(at(7, 4), false);
    assert.equal(at(8, 3), false);
    assert.equal(echoesClipStop(null, { generation: 7, listenerAction: 3, positionMs: 0 }), false);
  });
});

describe('Next with nothing current, and an end-of-episode timer (round 5 I3, I10)', () => {
  const unplayed = makeEpisode({ id: 'U1', podcastId: 'show', pubDate: NOW - MIN });
  const nothingCurrent: NextEpisodeInput = {
    currentEpisodeId: '',
    queueIds: [],
    queueEdits: EMPTY_QUEUE_EDITS,
    activePlaylist: undefined,
    episodes: [unplayed],
    podcastsById: { show: makePodcast({ id: 'show' }) },
    priorityPlay: false,
    allowLoop: false,
    nowMs: NOW,
  };

  it('starts from Unplayed when nothing is current and the queue is empty', () => {
    const result = resolveContinuousNext(nothingCurrent, { playlists: createBuiltInPlaylists() });
    assert.equal(result.nextId, 'U1');
    assert.equal(result.source, 'unplayed_fallback');
  });

  it('stops an auto-advance when an end-of-episode timer was set while it loaded', () => {
    const check = {
      next: makeEpisode({ id: 'N' }),
      showSubscribed: true,
      removed: false,
      fromFallback: false,
      listenerActed: false,
      continuousPlay: true,
      sleepTimerExpired: false,
      episodeEndTimerArmed: true,
      placedByListener: false,
      looped: false,
      loopLists: false,
      playlist: undefined,
      nowMs: NOW,
    };
    assert.equal(advanceStillWanted(check), false);
    assert.equal(advanceStillWanted({ ...check, episodeEndTimerArmed: false }), true);
  });
});

describe('store wiring for round 5 (I1, I3, I4, I6, I7, I9, I11)', () => {
  const root = path.resolve(__dirname, '../../..');
  const storeSrc = fs.readFileSync(path.join(root, 'src/store/usePineStore.ts'), 'utf8');
  const notesSrc = fs.readFileSync(path.join(root, 'src/engine/notes/notesService.ts'), 'utf8');
  const sliceFrom = (src: string, marker: string, length: number) => {
    const at = src.indexOf(marker);
    assert.ok(at !== -1, `${marker} must exist`);
    return src.slice(at, at + length);
  };

  it('clears the player after a load that is no longer wanted (round 6 I12)', () => {
    const start = storeSrc.indexOf('playEpisode: async (episodeId, options) =>');
    const end = storeSrc.indexOf('playEpisodeClip: async', start);
    assert.ok(start !== -1 && end > start);
    const play = storeSrc.slice(start, end);
    assert.ok(play.includes('if (unwanted) return clearDroppedLoad(reqId);'));
    const commit = "if (loadOutcome === 'drop' || options?.stillWanted?.() === false) {";
    assert.ok(play.includes(commit));
    const clear = sliceFrom(storeSrc, 'const clearDroppedLoad = (reqId: number) =>', 500);
    assert.ok(clear.includes('if (lastLoadStartReqId !== reqId) return;'));
    assert.ok(clear.includes('audioController.stopAndClear();'));
    assert.equal(storeSrc.includes('returnPlayerToStoreEpisode'), false);
  });

  it('checks Wi-Fi Only again after the Archive link wait', () => {
    const play = sliceFrom(storeSrc, 'playEpisode: async (episodeId, options) =>', 11000);
    const link = play.indexOf('fetchRestoredCopyLink(episode)');
    const recheck = play.indexOf('!(await streamAllowedNow(dropped))', link);
    assert.ok(link !== -1 && recheck > link);
    assert.ok(recheck < play.indexOf('audioController.loadAndPlay(playParams)'));
    // A newer play, a load no longer wanted or a key change during that check ends it too.
    const dropped = play.indexOf('if (dropped()) return;', recheck);
    assert.ok(dropped > recheck && dropped < play.indexOf('audioController.loadAndPlay(playParams)'));
  });

  it('counts marks, deletes, dismisses and sleep timers on the current episode', () => {
    const markAt = 'setEpisodePlayed: async (episodeId, played, options)';
    const marked = sliceFrom(storeSrc, markAt, 1000);
    assert.ok(marked.includes("const trigger = options?.trigger ?? 'manual';"));
    assert.ok(marked.includes("if (wasCurrent && trigger === 'manual') noteListenerAction();"));
    const clear = sliceFrom(storeSrc, 'const clearCurrentEpisode = ', 200);
    // Only when it supersedes loads: a key change must not cancel a library play (merge M2).
    assert.ok(clear.includes('if (supersedeLoads) {\n      noteListenerAction();'));
    // It also supersedes a load in flight (round 6 I18).
    assert.ok(clear.includes('supersedePendingPlays();'));
    assert.ok(sliceFrom(storeSrc, 'setSleepTimer: (mode) =>', 200).includes('noteListenerAction('));
    const dismiss = sliceFrom(storeSrc, 'dismissEpisode: async', 1500);
    assert.ok(dismiss.includes('clearCurrentEpisode()'));
    const wanted = sliceFrom(storeSrc, 'const advanceWantedNow = (', 1200);
    const consume = 'if (!wanted && episodeEndTimerArmed) consumeEpisodeEndSleepTimer();';
    assert.ok(wanted.includes(consume));
  });

  it('keeps Play Next on the current episode from touching the queue', () => {
    const next = sliceFrom(storeSrc, 'playNextInQueue: (episodeId) =>', 200);
    assert.ok(next.includes('if (episodeId !== get().playback.currentEpisodeId)'));
  });

  it('tracks the media variant switch as a pending play', () => {
    assert.ok(
      storeSrc.includes('trackPendingPlay(episodeId, () => switchCurrentEpisodeMediaVariant(expectedEpisodeId))')
    );
  });

  it('lets a later tap or a listener action win over a Notes play', () => {
    const notePlay = sliceFrom(notesSrc, 'async function playNoteEpisode(', 1400);
    assert.ok(notePlay.includes('stillWanted: () => noListenerActionSince(tapIntent)'));
    const clip = sliceFrom(notesSrc, 'export async function playClipFromNote(', 800);
    // The playing clip keeps its end until the new play commits.
    assert.equal(clip.includes('setActiveClipEndMs'), false);
  });

  it('starts no completion for the finish that follows a clip stop at the end', () => {
    const finish = sliceFrom(storeSrc, 'if (status.didJustFinish) {', 400);
    assert.ok(finish.includes('if (echoesClipStop(clipStoppedAt, finish)) return;'));
    const stop = sliceFrom(storeSrc, 'const stopAtClipEnd = (', 800);
    assert.ok(stop.includes('consumeEpisodeEndSleepTimer();'));
  });
});

describe('external changes, Loop Lists in manual playlists, clip arming (round 6)', () => {
  it("does not count an item's first play as the listener's resume (I13)", () => {
    // The load's own start (or its deferred seek's play) must not cancel a Next.
    assert.equal(externalChangeIsListenerAction('external_resume', false), false);
    assert.equal(externalChangeIsListenerAction('external_resume', true), true);
    assert.equal(externalChangeIsListenerAction('external_pause', true), true);
    assert.equal(externalChangeIsListenerAction('none', true), false);
  });

  const episodes = [
    makeEpisode({ id: 'A', isPlayed: true }),
    makeEpisode({ id: 'B', isPlayed: true }),
    makeEpisode({ id: 'N' }),
  ];
  const manualLoop: NextEpisodeInput = {
    currentEpisodeId: 'A',
    queueIds: ['A', 'B', 'N'],
    queueEdits: EMPTY_QUEUE_EDITS,
    activePlaylist: makeManualPlaylist(['A', 'N']),
    episodes,
    podcastsById: { pod_1: makePodcast() },
    priorityPlay: true,
    allowLoop: false,
    loopLists: true,
    nowMs: NOW,
  };

  it('drops an entry taken out of a manual playlist, even with Loop Lists (I16)', () => {
    // B left the manual list: the listener removed it, so a played B does not stay.
    assert.deepEqual(resolveNextEpisode(manualLoop).queueIds, ['A', 'N']);
  });

  it('arms a clip end that the first status after its seek already passed (I17)', () => {
    const passed = { clipEndMs: 60_000, positionMs: 61_000, isPlaying: true };
    // Armed by the seek: the first status is past the end of a short or fast clip.
    assert.equal(clipBoundaryStep({ ...passed, armed: true }), 'stop');
    assert.equal(clipBoundaryStep({ ...passed, armed: false }), 'wait');
  });
});

describe('store wiring for round 6 (I13, I15, I17, I18)', () => {
  const root = path.resolve(__dirname, '../../..');
  const storeSrc = fs.readFileSync(path.join(root, 'src/store/usePineStore.ts'), 'utf8');
  const notesSrc = fs.readFileSync(path.join(root, 'src/engine/notes/notesService.ts'), 'utf8');
  const sliceFrom = (src: string, marker: string, length: number) => {
    const at = src.indexOf(marker);
    assert.ok(at !== -1, `${marker} must exist`);
    return src.slice(at, at + length);
  };

  it('counts an external change only after the item first played (I13)', () => {
    const external = sliceFrom(storeSrc, 'const handleExternalPlayStateChange = (', 2000);
    const before = external.indexOf('const itemPlayedBefore = playedGen === status.generation;');
    const recorded = external.indexOf('if (lastStatusPlaying) playedGen = status.generation;');
    assert.ok(before !== -1 && recorded > before);
    const counted = 'externalChangeIsListenerAction(transition, itemPlayedBefore))';
    assert.ok(external.includes(`${counted} noteListenerAction();`));
  });

  it('uses up an end-of-episode timer when a completion yields (I15)', () => {
    const completion = sliceFrom(storeSrc, 'const handleEpisodeCompleted = async', 1800);
    const consume = '=== episodeId) consumeEpisodeEndSleepTimer();';
    const yielded = completion.indexOf("cleanupAfterCompletion(episode, 'yield')");
    assert.ok(completion.indexOf(consume) !== -1 && completion.indexOf(consume) < yielded);
  });

  it('arms a clip end once its seek or load resolved (I17)', () => {
    const seek = sliceFrom(notesSrc, 'async function seekCurrentNoteEpisode(', 1400);
    const armed = seek.indexOf('store.armClipEnd(episodeId, mark)');
    assert.ok(armed !== -1 && seek.indexOf('await seek;') < armed);
    const start = storeSrc.indexOf('playEpisodeClip: async');
    const end = storeSrc.indexOf('armClipEnd: (episodeId, intent)', start);
    assert.ok(start >= 0 && end > start);
    const clip = storeSrc.slice(start, end);
    const seeked = clip.indexOf('await seekPlayer(safeStart);');
    assert.ok(seeked !== -1 && seeked < clip.indexOf('clipEndArmed = true;'));
    const commit = sliceFrom(storeSrc, 'clipEpisodeId = episodeId;\n      clipWindowSeq++;', 200);
    assert.ok(commit.includes('clipEndArmed = true;'));
  });

  it('supersedes a load in flight when the current episode is cleared (I18)', () => {
    const clearAt = 'const clearCurrentEpisode = (supersedeLoads = true) =>';
    const clear = sliceFrom(storeSrc, clearAt, 400);
    const superseded = clear.indexOf('if (supersedeLoads) {');
    assert.ok(superseded !== -1 && superseded < clear.indexOf('audioController.stopAndClear();'));
    // A recovery key change cancels only a stream's own play (`archiveStreamReqId`).
    assert.ok(storeSrc.includes('stopPlaybackOfRemovedEpisodes(streams, false);'));
  });
});

describe('Notes taps, manual history, completion ends, fallback targets (round 7)', () => {
  const noPlacements: QueuePlacements = { playNext: new Set(), appended: new Set() };

  it('drops an entry taken out of a manual playlist from the history too (I20)', () => {
    // A was played and taken out of the manual list while B plays; the loop wraps to B.
    const manual: NextEpisodeInput = {
      currentEpisodeId: 'B',
      queueIds: ['A', 'B', 'C'],
      queueEdits: EMPTY_QUEUE_EDITS,
      activePlaylist: makeManualPlaylist(['B', 'C']),
      episodes: [
        makeEpisode({ id: 'A', isPlayed: true }),
        makeEpisode({ id: 'B' }),
        makeEpisode({ id: 'C' }),
      ],
      podcastsById: { pod_1: makePodcast() },
      priorityPlay: true,
      allowLoop: true,
      loopLists: true,
      nowMs: NOW,
    };
    assert.deepEqual(resolveNextEpisode(manual).queueIds, ['B', 'C']);
    const atEnd = resolveNextEpisode({ ...manual, currentEpisodeId: 'C' });
    assert.deepEqual(atEnd, { nextId: 'B', queueIds: ['B', 'C'], looped: true });
  });

  it('keeps the history of a smart playlist when an entry left it', () => {
    const merged = mergeRefreshedQueue(['A', 'B', 'C'], ['B', 'C'], 'B', noPlacements, {
      keepsPassed: () => true,
    });
    assert.deepEqual(merged, ['A', 'B', 'C']);
    const manual = mergeRefreshedQueue(['A', 'B', 'C'], ['B', 'C'], 'B', noPlacements, {
      keepsPassed: (id) => id !== 'A',
    });
    assert.deepEqual(manual, ['B', 'C']);
  });

  it('saves a completion at the longest known duration (I21)', () => {
    // The feed says 30:00; the audio runs 31:00.
    const episode = { positionMs: 10 * MIN, durationMs: 30 * MIN };
    const finished = (livePositionMs: number, liveDurationMs: number) =>
      playedMarkPosition({
        episode,
        livePositionMs,
        liveDurationMs,
        preservePosition: false,
        trigger: 'finished',
      });
    const byPlayer = finished(31 * MIN, 31 * MIN);
    assert.deepEqual(byPlayer, {
      positionMs: 31 * MIN,
      durationMs: 31 * MIN,
      movesLivePosition: true,
    });
    assert.equal(finished(31 * MIN, 0).durationMs, 31 * MIN);
    assert.equal(finished(29 * MIN, 0).durationMs, 30 * MIN);
    // A later feed refresh puts 30:00 back: the saved end still restarts from 0.
    const refreshed = { ...byPlayer, durationMs: 30 * MIN, isPlayed: true };
    assert.equal(resolveResumePositionMs(refreshed), 0);
  });

  it('never picks imported media for the Unplayed fallback (I22)', () => {
    const imported = makePodcast({ id: 'imported', isImportedMedia: true });
    const input: NextEpisodeInput = {
      currentEpisodeId: 'A1',
      queueIds: ['A1'],
      queueEdits: EMPTY_QUEUE_EDITS,
      activePlaylist: undefined,
      episodes: [
        makeEpisode({ id: 'A1', podcastId: 'show', isPlayed: true }),
        makeEpisode({ id: 'F1', podcastId: 'imported', pubDate: NOW }),
        makeEpisode({ id: 'U1', podcastId: 'show', pubDate: NOW - MIN }),
      ],
      podcastsById: { show: makePodcast({ id: 'show' }), imported },
      priorityPlay: false,
      allowLoop: false,
      nowMs: NOW,
    };
    const context = { playlists: createBuiltInPlaylists() };
    assert.equal(resolveContinuousNext(input, context).nextId, 'U1');
    const onlyImported = { ...input, episodes: input.episodes.slice(0, 2) };
    assert.equal(resolveContinuousNext(onlyImported, context).nextId, null);
  });

  it('drops a fallback target that was played or archived before it started (I22)', () => {
    const target = {
      next: makeEpisode({ id: 'U' }),
      showSubscribed: true,
      removed: false,
      fromFallback: true,
      listenerActed: false,
    };
    const played = { ...target, next: makeEpisode({ id: 'U', isPlayed: true }) };
    const archived = { ...target, next: makeEpisode({ id: 'U', isArchived: true }) };
    assert.equal(nextStillWanted(target), true);
    assert.equal(nextStillWanted(played), false);
    assert.equal(nextStillWanted(archived), false);
    // A queued entry the listener steps to with Next still plays when it is played.
    assert.equal(nextStillWanted({ ...played, fromFallback: false }), true);
    const auto = {
      ...played,
      continuousPlay: true,
      sleepTimerExpired: false,
      episodeEndTimerArmed: false,
      placedByListener: true,
      looped: false,
      loopLists: false,
      playlist: undefined,
      nowMs: NOW,
    };
    assert.equal(advanceStillWanted(auto), false);
  });

  it('starts a playlist as if nothing was tapped when the tapped episode is gone (I23)', () => {
    const plan = (playlist: Playlist, startEpisodeId: string) =>
      planPlaylistStart({
        playlist,
        list: [makeEpisode({ id: 'A', isPlayed: true }), makeEpisode({ id: 'B' })],
        podcastsById: { pod_1: makePodcast() },
        priorityPlay: true,
        startEpisodeId,
        inLibrary: (id) => id !== 'Gone',
      });
    const manual = makeManualPlaylist(['A', 'B']);
    assert.deepEqual(plan(manual, 'Gone'), { startId: 'A', queueIds: ['A', 'B'] });
    assert.deepEqual(plan(manual, 'Left'), { startId: 'Left', queueIds: ['Left', 'A', 'B'] });
    const smart = createBuiltInPlaylists().find((pl) => pl.id === UNPLAYED_PLAYLIST_ID)!;
    assert.equal(plan(smart, 'Gone')?.startId, 'B');
  });
});

describe('store wiring for round 7 (I19, I22, I23)', () => {
  const root = path.resolve(__dirname, '../../..');
  const storeSrc = fs.readFileSync(path.join(root, 'src/store/usePineStore.ts'), 'utf8');
  const notesSrc = fs.readFileSync(path.join(root, 'src/engine/notes/notesService.ts'), 'utf8');
  const sliceFrom = (src: string, marker: string, length: number) => {
    const at = src.indexOf(marker);
    assert.ok(at !== -1, `${marker} must exist`);
    return src.slice(at, at + length);
  };

  it('counts a Notes play tap as a listener action before any await (I19)', () => {
    const notePlay = sliceFrom(notesSrc, 'export async function playOrRedownloadFromNote(', 800);
    const tapped = notePlay.indexOf("options.mode === 'play' ? beginListenerTap()");
    assert.ok(tapped !== -1 && tapped < notePlay.indexOf('await '));
    const tap = sliceFrom(storeSrc, 'export function beginListenerTap(): ListenerTap {', 200);
    const counted = tap.indexOf('noteListenerAction();');
    assert.ok(counted !== -1 && counted < tap.indexOf('intent: getPlayIntentMark()'));
  });

  it('marks a fallback target as one while its load runs (I22)', () => {
    const target = sliceFrom(storeSrc, 'const liveAdvanceTarget = (', 900);
    assert.ok(target.includes('fromFallback: needsUnplayedAtCommit({'));
    const next = sliceFrom(storeSrc, 'playNextEpisode: async () => {', 1600);
    assert.ok(next.includes('...liveAdvanceTarget(get(), nextId, selection),'));
  });

  it('claims no request for an episode gone from the library (I23)', () => {
    const play = sliceFrom(storeSrc, 'playEpisode: async (episodeId, options) => {', 12000);
    const missing = play.indexOf('if (!episode) return;');
    assert.ok(missing !== -1 && missing < play.indexOf('claimPlayRequest('));
    assert.ok(missing < play.indexOf('stickyPlaybackError = false;'));
    const playlist = sliceFrom(storeSrc, 'playPlaylist: async (playlistId, startEpisodeId, options)', 800);
    assert.ok(playlist.includes('inLibrary: (id) => state.episodes.some((e) => e.id === id),'));
  });
});

describe('Notes taps, newer requests, imported media and clip stops (round 8)', () => {
  it('holds the pending-play slot for a tap until its request starts (I24)', () => {
    const slot = new PendingPlaySlot();
    const release = slot.holdForTap();
    assert.equal(slot.isLoading, true);
    assert.equal(slot.episodeId, null);
    // The tap's request takes the slot, then the tap lets go: the request still holds it.
    const reqId = slot.take(4, 5, 'N');
    release();
    assert.equal(slot.isLoading, true);
    slot.release(reqId);
    assert.equal(slot.isLoading, false);
  });

  it('counts each tap release once', () => {
    const slot = new PendingPlaySlot();
    const first = slot.holdForTap();
    const second = slot.holdForTap();
    first();
    first();
    assert.equal(slot.isLoading, true);
    second();
    assert.equal(slot.isLoading, false);
  });

  it('drops a conditional load that a newer request overtook (I24)', () => {
    const outcome = (requestIsCurrent: boolean, conditional: boolean) =>
      classifyLoadOutcome({ superseded: false, requestIsCurrent, conditional });
    assert.equal(outcome(false, true), 'drop');
    assert.equal(outcome(true, true), 'commit_playing');
    assert.equal(outcome(false, false), 'commit_paused');
    const superseded = { superseded: true, requestIsCurrent: false, conditional: true };
    assert.equal(classifyLoadOutcome(superseded), 'discard');
  });

  it('runs no Unplayed fallback after imported media (I25)', () => {
    const imported = makePodcast({ id: 'imported', isImportedMedia: true });
    const input: NextEpisodeInput = {
      currentEpisodeId: 'F2',
      queueIds: ['F1', 'F2'],
      queueEdits: EMPTY_QUEUE_EDITS,
      activePlaylist: undefined,
      episodes: [
        makeEpisode({ id: 'F1', podcastId: 'imported', isPlayed: true }),
        makeEpisode({ id: 'F2', podcastId: 'imported', isPlayed: true }),
        makeEpisode({ id: 'U1', podcastId: 'show', pubDate: NOW }),
      ],
      podcastsById: { show: makePodcast({ id: 'show' }), imported },
      priorityPlay: false,
      allowLoop: false,
      nowMs: NOW,
    };
    const context = { playlists: createBuiltInPlaylists() };
    assert.equal(resolveContinuousNext(input, context).nextId, null);
    // Loop Lists stays inside the personal files.
    const looping = resolveContinuousNext({ ...input, allowLoop: true, loopLists: true }, context);
    assert.deepEqual(looping, { nextId: 'F1', queueIds: ['F1', 'F2'], looped: true });
  });
});

describe('store wiring for round 8 (I24, I26, I27)', () => {
  const root = path.resolve(__dirname, '../../..');
  const storeSrc = fs.readFileSync(path.join(root, 'src/store/usePineStore.ts'), 'utf8');
  const notesSrc = fs.readFileSync(path.join(root, 'src/engine/notes/notesService.ts'), 'utf8');
  const sliceFrom = (src: string, marker: string, length: number) => {
    const at = src.indexOf(marker);
    assert.ok(at !== -1, `${marker} must exist`);
    return src.slice(at, at + length);
  };

  it('holds the slot from the Notes tap until its play has started (I24)', () => {
    const tap = sliceFrom(storeSrc, 'export function beginListenerTap(): ListenerTap {', 200);
    assert.ok(tap.includes('release: pendingPlay.holdForTap()'));
    const entry = sliceFrom(notesSrc, 'export async function playOrRedownloadFromNote(', 700);
    assert.ok(entry.includes('} finally {\n    tap?.release();'));
    const find = sliceFrom(notesSrc, 'async function findAndPlayNote(', 4000);
    const started = find.indexOf('const playing = playNoteEpisode(');
    const released = find.indexOf('tap?.release();');
    assert.ok(started !== -1 && started < released && released < find.indexOf('await playing;'));
    const completion = sliceFrom(storeSrc, 'const handleEpisodeCompleted = async', 400);
    assert.ok(completion.includes('const playLoadingAtEnd = pendingPlay.isLoading;'));
  });

  it('drops an advance or Notes load that a newer request overtook (I24)', () => {
    const commit = sliceFrom(storeSrc, 'const loadOutcome = classifyLoadOutcome({', 500);
    assert.ok(commit.includes('conditional: options?.stillWanted !== undefined,'));
    assert.ok(commit.includes("if (loadOutcome === 'drop' || options?.stillWanted?.() === false)"));
  });

  it('cleans up a superseded or failed clip and arms by intent (I26)', () => {
    const seek = sliceFrom(notesSrc, 'async function seekCurrentNoteEpisode(', 1400);
    const superseded = seek.indexOf('if (!isPlayIntentCurrent(mark)) {\n      dropClip();');
    assert.ok(superseded !== -1);
    assert.ok(seek.includes('} catch (err) {\n    dropClip();\n    throw err;'));
    const clear = sliceFrom(storeSrc, 'clearClipEnd: (clip) => {', 300);
    assert.ok(clear.includes('if (clip !== clipWindowSeq) return;'));
    const arm = sliceFrom(storeSrc, 'armClipEnd: (episodeId, intent) => {', 400);
    assert.ok(arm.includes('isPlayIntentCurrent(intent)'));
    assert.equal(arm.includes('activePlaybackGen'), false);
  });

  it('keeps Skip Outro from acting on a clip stop echo (I26)', () => {
    const stop = sliceFrom(storeSrc, 'const stopAtClipEnd = (', 800);
    const mark = 'clipStoppedAt = clipStopMark(';
    const marked = stop.indexOf(mark);
    assert.ok(marked !== -1 && marked < stop.indexOf('if (clipEndsEpisode('));
    const outro = sliceFrom(storeSrc, 'const clipStopEcho = echoesClipStop(clipStoppedAt, {', 1400);
    const guarded = outro.indexOf('!clipStopEcho &&');
    assert.ok(guarded !== -1 && guarded < outro.indexOf('handleEpisodeCompleted(ep.id)'));
  });

  it('seeks a paused current episode and reloads only a cleared player (I27)', () => {
    const notePlay = sliceFrom(notesSrc, 'async function playNoteEpisode(', 1100);
    // The time against the measured end: `currentEpisodeTap` (round 4, Astra F7).
    const seekRule = 'inPlace: live.currentEpisodeId === episodeId && canSeekCurrentInPlace(episodeId),';
    assert.ok(notePlay.includes(seekRule));
    assert.ok(notePlay.includes('return seekCurrentNoteEpisode(episodeId, startMs, clipEndMs);'));
    assert.equal(notePlay.includes('live.isPlaying'), false);
    const seek = sliceFrom(notesSrc, 'async function seekCurrentNoteEpisode(', 1600);
    const resume = 'playback.isPlaying) await store.resumeAtPosition();';
    assert.ok(seek.includes(`if (!usePineStore.getState().${resume}`));
    const variant = sliceFrom(storeSrc, 'const clearedPlayerVariant = (', 500);
    assert.ok(variant.includes('if (playerHoldsLiveItem(episode.id, false)) return null;'));
    const play = storeSrc.slice(
      storeSrc.indexOf('playEpisode: async (episodeId, options) => {'),
      storeSrc.indexOf('playEpisodeClip: async (episodeId, startMs, endMs) => {')
    );
    assert.ok(play.includes('const variant = clearedPlayerVariant(state, episode);'));
    assert.ok(play.includes('!state.silentStreamCacheById[episodeId] &&'));
    assert.ok(play.includes('overrideMediaUrl: archiveLink ?? variant?.url,'));
    assert.ok(play.includes('usingAlternateMedia: shownVariant !== null,'));
  });
});

describe('advance loads, saved ends, fallback snapshots and clip echoes (round 9)', () => {
  const holds = {
    episodeId: 'A',
    storeGeneration: 4,
    playerGeneration: 4,
    playerEpisodeId: 'A',
    requestLoading: false,
  };

  it('seeks in place only while the player holds the current episode, idle (I28)', () => {
    assert.equal(canSeekInPlace(holds), true);
    // An advance replacing the item: the player owns B under a newer generation.
    assert.equal(canSeekInPlace({ ...holds, playerGeneration: 5, playerEpisodeId: 'B' }), false);
    assert.equal(canSeekInPlace({ ...holds, playerGeneration: 5 }), false);
    assert.equal(canSeekInPlace({ ...holds, requestLoading: true }), false);
    assert.equal(canSeekInPlace({ ...holds, storeGeneration: 0, playerGeneration: 0 }), false);
    const slot = new PendingPlaySlot();
    slot.holdForTap();
    assert.equal(slot.hasRequest, false);
    slot.take(1, 2, 'B');
    assert.equal(slot.hasRequest, true);
  });

  it('never flushes a position past its own duration (I29)', () => {
    assert.deepEqual(flushedProgress(180_000, 100_000), {
      positionMs: 180_000,
      durationMs: 180_000,
    });
    assert.deepEqual(flushedProgress(50_000, 100_000), { positionMs: 50_000, durationMs: 100_000 });
    assert.deepEqual(flushedProgress(50_000, 0), { positionMs: 50_000, durationMs: 0 });
  });

  const show = makePodcast({ id: 'show' });
  const fallbackRun: NextEpisodeInput = {
    currentEpisodeId: 'A1',
    queueIds: ['A1'],
    queueEdits: EMPTY_QUEUE_EDITS,
    activePlaylist: undefined,
    episodes: [
      makeEpisode({ id: 'A1', podcastId: 'show', isPlayed: true }),
      makeEpisode({ id: 'U1', podcastId: 'show', pubDate: NOW }),
      makeEpisode({ id: 'U2', podcastId: 'show', pubDate: NOW - MIN }),
      makeEpisode({ id: 'U3', podcastId: 'show', pubDate: NOW - 2 * MIN }),
    ],
    podcastsById: { show },
    priorityPlay: false,
    allowLoop: false,
    nowMs: NOW,
  };
  const context = { playlists: createBuiltInPlaylists() };

  it('re-checks every episode the fallback appended (I30)', () => {
    const handoff = resolveContinuousNext(fallbackRun, context);
    assert.deepEqual(handoff.appendedIds, ['U1', 'U2', 'U3']);
    const appendedIds = new Set(handoff.appendedIds);
    // U1 plays; another device marks U2 played (gPodder). Selection skips it.
    const marked = fallbackRun.episodes.map((ep) =>
      ep.id === 'U1' || ep.id === 'U2' ? { ...ep, isPlayed: true } : ep
    );
    const fromU1 = { ...fallbackRun, currentEpisodeId: 'U1', queueIds: handoff.queueIds };
    const next = resolveContinuousNext({ ...fromU1, episodes: marked }, context);
    assert.equal(next.nextId, 'U3');
    // U2 was picked, then marked played while it loaded: the commit drops it.
    const toU2 = resolveContinuousNext(fromU1, context);
    assert.equal(toU2.nextId, 'U2');
    const check = { selection: toU2, nextId: 'U2', appendedIds, placedByListener: false };
    assert.equal(needsUnplayedAtCommit(check), true);
    const target = {
      next: makeEpisode({ id: 'U2', podcastId: 'show', isPlayed: true }),
      showSubscribed: true,
      removed: false,
      fromFallback: needsUnplayedAtCommit(check),
      listenerActed: false,
    };
    assert.equal(nextStillWanted(target), false);
  });

  it('lets only a listener placement replay an appended episode (I30, round 10)', () => {
    const appendedIds = new Set(['U2']);
    const loop = { nextId: 'U2', queueIds: ['U2'], looped: true };
    const step = { ...loop, looped: false };
    const needs = (selection: typeof loop, nextId: string, placedByListener: boolean) =>
      needsUnplayedAtCommit({ selection, nextId, appendedIds, placedByListener });
    assert.equal(needs(loop, 'U2', false), true);
    assert.equal(needs(loop, 'X', false), false);
    assert.equal(needs(step, 'U2', true), false);
    assert.equal(needs(step, 'X', false), false);
    assert.equal(needs(step, 'U2', false), true);
  });

  it('saves and restores the episodes Next passed, newest kept (I31)', () => {
    const many = Array.from({ length: MAX_PERSISTED_RUN_IDS + 20 }, (_, i) => `P${i}`);
    const saved = compactRunIds(new Set(many));
    assert.equal(saved.length, MAX_PERSISTED_RUN_IDS);
    assert.equal(saved[0], 'P20');
    assert.equal(saved.at(-1), `P${MAX_PERSISTED_RUN_IDS + 19}`);
    const library = new Set(['A', 'B']);
    assert.deepEqual(sanitizeRunIds(['A', 'Gone', 7, 'B', 'A'], library), ['A', 'B']);
    assert.deepEqual(sanitizeRunIds({ A: true }, library), []);
    assert.deepEqual(sanitizeRunIds(null, library), []);
  });

  it('bounds a clip stop echo by position (I32)', () => {
    const stop = clipStopMark({
      generation: 3,
      listenerAction: 9,
      clipEndMs: 10 * MIN,
      durationMs: 30 * MIN,
      reachedMs: 10 * MIN + 400,
    });
    const status = (positionMs: number) => ({ generation: 3, listenerAction: 9, positionMs });
    // A playing status queued before the pause: an echo.
    assert.equal(echoesClipStop(stop, status(10 * MIN + 500)), true);
    // A headset resume the app could not see, then the real finish 20 minutes on.
    assert.equal(echoesClipStop(stop, status(30 * MIN)), false);
    assert.equal(echoesClipStop(stop, status(10 * MIN + 400 + CLIP_ECHO_TOLERANCE_MS)), true);
    assert.equal(echoesClipStop(stop, status(10 * MIN + 400 + CLIP_ECHO_TOLERANCE_MS + 1)), false);
    // A clip that ends the episode: the player's own finish at the end is its echo.
    const atEnd = clipStopMark({
      generation: 3,
      listenerAction: 9,
      clipEndMs: 30 * MIN - 4_000,
      durationMs: 30 * MIN,
      reachedMs: 30 * MIN - 4_000,
    });
    assert.equal(echoesClipStop(atEnd, status(30 * MIN)), true);
  });
});

describe('store wiring for round 9 (I28-I33)', () => {
  const root = path.resolve(__dirname, '../../..');
  const storeSrc = fs.readFileSync(path.join(root, 'src/store/usePineStore.ts'), 'utf8');
  const notesSrc = fs.readFileSync(path.join(root, 'src/engine/notes/notesService.ts'), 'utf8');
  const sliceFrom = (src: string, marker: string, length: number) => {
    const at = src.indexOf(marker);
    assert.ok(at !== -1, `${marker} must exist`);
    return src.slice(at, at + length);
  };

  it('reloads the current episode while an advance loads (I28)', () => {
    const notePlay = sliceFrom(notesSrc, 'async function playNoteEpisode(', 900);
    assert.ok(notePlay.includes('canSeekCurrentInPlace(episodeId)'));
    const holds = sliceFrom(storeSrc, 'function playerHoldsLiveItem(', 400);
    assert.ok(holds.includes('playerEpisodeId: audioController.getActiveEpisodeId(),'));
    const check = sliceFrom(storeSrc, 'export function canSeekCurrentInPlace(', 200);
    assert.ok(check.includes('playerHoldsLiveItem(episodeId, pendingPlay.hasRequest)'));
    // The reload keeps the Audio Only or Video choice of the item the advance replaced.
    const variant = sliceFrom(storeSrc, 'const clearedPlayerVariant = (', 500);
    assert.ok(variant.includes('playerHoldsLiveItem(episode.id, false)'));
  });

  it('holds the saved end and duration for saving, and guards every flush (I29, I39)', () => {
    const hold = sliceFrom(storeSrc, 'const holdSavedEnd = (', 900);
    assert.ok(hold.includes('const heldDurationMs = Math.max(durationMs, positionMs);'));
    const mark = 'holdSavedEnd(episodeId, updated.positionMs, updated.durationMs);';
    assert.ok(storeSrc.includes(mark));
    const flush = sliceFrom(storeSrc, 'const commitCurrentPositionToEpisodesList = (', 700);
    assert.ok(flush.includes('positionForSave(episodeId, livePositionMs, known)'));
    const gpodder = sliceFrom(storeSrc, 'const enqueueGPodderAction = (', 900);
    assert.ok(gpodder.includes('flushedProgress(positionSec, totalSec).durationMs'));
  });

  it('remembers the snapshot and checks its entries at commit (I30)', () => {
    const advance = sliceFrom(storeSrc, 'const startAdvance = (', 700);
    const remember = 'rememberRunIds(fallbackAppendedIds, selection.appendedIds ?? []);';
    assert.ok(advance.includes(remember));
    const target = sliceFrom(storeSrc, 'const liveAdvanceTarget = (', 900);
    assert.ok(target.includes('fromFallback: needsUnplayedAtCommit({'));
    assert.ok(target.includes('appendedIds: fallbackAppendedIds,'));
  });

  it('saves the run with the session and restores it against the library (I31)', () => {
    const save = sliceFrom(storeSrc, 'const scheduleSessionSave = () => {', 900);
    assert.ok(save.includes('passedIds: compactRunIds(passedEpisodeIds),'));
    assert.ok(save.includes('fallbackIds: compactRunIds(fallbackAppendedIds),'));
    const restored = 'sanitizeRunIds(data.lastPassedIds, validEpIds)';
    assert.ok(storeSrc.includes(`restoreRunIds(passedEpisodeIds, ${restored});`));
    const next = sliceFrom(storeSrc, 'playNextEpisode: async () => {', 900);
    assert.ok(next.includes('rememberRunIds(passedEpisodeIds, [current.id]);'));
  });

  it('marks a clip stop with its position and passes it to every echo check (I32)', () => {
    const stop = sliceFrom(storeSrc, 'const stopAtClipEnd = (', 800);
    assert.ok(stop.includes('reachedMs: status.positionMs,'));
    assert.equal(storeSrc.split('effectiveDuration, status);').length - 1, 2);
    const finish = sliceFrom(storeSrc, 'if (status.didJustFinish) {', 400);
    assert.ok(finish.includes('positionMs: status.positionMs,'));
    const outro = sliceFrom(storeSrc, 'const clipStopEcho = echoesClipStop(clipStoppedAt, {', 300);
    assert.ok(outro.includes('positionMs: status.positionMs,'));
  });

  it('marks only Up Next rows with the up_next source (I33)', () => {
    const swiftPath = 'modules/spruce-carplay/ios/SpruceCarPlayManager.swift';
    const swift = fs.readFileSync(path.join(root, swiftPath), 'utf8');
    assert.equal(swift.split('source: "up_next"').length - 1, 1);
    const upNext = sliceFrom(swift, 'if caps.upNext > 0 {', 400);
    assert.ok(upNext.includes('source: "up_next"'));
    const types = fs.readFileSync(path.join(root, 'modules/spruce-carplay/index.ts'), 'utf8');
    assert.ok(types.includes("source?: 'up_next';"));
    const bridgePath = 'src/engine/carplay/carplayBridge.ts';
    const bridge = fs.readFileSync(path.join(root, bridgePath), 'utf8');
    assert.ok(bridge.includes('{ episodeId: cmd.episodeId, source: cmd.source }'));
  });
});

describe('a wrapped queue keeps every entry reachable (round 10 I34)', () => {
  const show = makePodcast({ id: 'show' });
  // A show queue A, B, C; A and B finished. No Unplayed playlist, so no fallback.
  const looping: NextEpisodeInput = {
    currentEpisodeId: 'C',
    queueIds: ['A', 'B', 'C'],
    queueEdits: EMPTY_QUEUE_EDITS,
    activePlaylist: undefined,
    episodes: [
      makeEpisode({ id: 'A', podcastId: 'show', isPlayed: true }),
      makeEpisode({ id: 'B', podcastId: 'show', isPlayed: true }),
      makeEpisode({ id: 'C', podcastId: 'show' }),
    ],
    podcastsById: { show },
    priorityPlay: false,
    allowLoop: true,
    loopLists: true,
    nowMs: NOW,
  };
  const noUnplayed = { playlists: [] };
  const step = (currentEpisodeId: string, wrapped: boolean) => {
    const pick = resolveContinuousNext({ ...looping, currentEpisodeId, wrapped }, noUnplayed);
    return [pick.nextId, pick.looped];
  };

  it('walks the whole queue again after Loop Lists wraps it, as base does', () => {
    // The wrap itself.
    assert.deepEqual(step('C', false), ['A', true]);
    // Before round 10 a played B was out of reach: A went straight to C.
    assert.deepEqual(step('A', false), ['C', false]);
    // Once wrapped, B plays again (a replay, from its start), then C, then the wrap.
    assert.deepEqual(step('A', true), ['B', true]);
    assert.deepEqual(step('B', true), ['C', false]);
    assert.deepEqual(step('C', true), ['A', true]);
  });

  it('keeps the unplayed-only rule for the entries the fallback appended', () => {
    const episodes = [
      makeEpisode({ id: 'S1', podcastId: 'show', isPlayed: true }),
      makeEpisode({ id: 'O1', podcastId: 'show', isPlayed: true }),
      makeEpisode({ id: 'O2', podcastId: 'show' }),
    ];
    const appended: NextEpisodeInput = {
      ...looping,
      currentEpisodeId: 'S1',
      queueIds: ['S1', 'O1', 'O2'],
      episodes,
      wrapped: true,
      unplayedOnlyIds: new Set(['O1', 'O2']),
    };
    // A sync marked O1 played: the wrapped walk passes it, the loop step too.
    assert.equal(resolveNextEpisode(appended).nextId, 'O2');
    const allPlayed = episodes.map((ep) => ({ ...ep, isPlayed: true }));
    const wrap = { ...appended, currentEpisodeId: 'O2', queueIds: ['O1', 'S1', 'O2'] };
    assert.deepEqual(resolveNextEpisode({ ...wrap, episodes: allPlayed }).nextId, 'S1');
    // Unless the listener placed it.
    const placed = { ...EMPTY_QUEUE_EDITS, appendedIds: ['O1'] };
    const fromS1 = { ...appended, episodes: allPlayed, queueEdits: placed };
    assert.equal(resolveNextEpisode(fromS1).nextId, 'O1');
  });

  it('follows the unplayed-only rule while Loop Lists has not wrapped the queue', () => {
    const fresh = { ...looping, currentEpisodeId: 'A', wrapped: false };
    assert.equal(resolveNextEpisode({ ...fresh, allowLoop: false }).nextId, 'C');
  });
});

describe('store wiring for round 10 (I34)', () => {
  const root = path.resolve(__dirname, '../../..');
  const storeSrc = fs.readFileSync(path.join(root, 'src/store/usePineStore.ts'), 'utf8');
  const sliceFrom = (marker: string, length: number) => {
    const at = storeSrc.indexOf(marker);
    assert.ok(at !== -1, `${marker} must exist`);
    return storeSrc.slice(at, at + length);
  };

  it('marks the queue wrapped when a loop step commits, until a new queue', () => {
    // The next-episode input is built in one place, for Next and for Up Next commits (Q2).
    const select = sliceFrom('const sessionNextInput = (', 1100);
    assert.ok(select.includes('wrapped: queueWrapped && curState.settings.loopLists,'));
    assert.ok(select.includes('unplayedOnlyIds: fallbackAppendedIds,'));
    const resolve = sliceFrom('const resolveNextEpisodeSelection = (', 500);
    assert.ok(resolve.includes('resolveContinuousNext(sessionNextInput(currentEpisodeId,'));
    assert.ok(sliceFrom('const startAdvance = (', 900).includes('wrapsQueue: selection.looped,'));
    const newQueue = '      if (!options?.keepQueueEdits) {\n        passedEpisodeIds';
    const commit = sliceFrom(newQueue, 300);
    const cleared = commit.indexOf('queueWrapped = false;');
    assert.ok(cleared !== -1 && cleared < commit.indexOf('if (options?.wrapsQueue) queueWrapped'));
  });

  it('saves the wrapped queue with the session and restores it', () => {
    const save = sliceFrom('const scheduleSessionSave = () => {', 900);
    assert.ok(save.includes('wrapped: queueWrapped,'));
    assert.ok(storeSrc.includes('queueWrapped = data.lastQueueWrapped === true;'));
  });
});

describe('Add to End, and cleanup of a replaced episode (rounds 11, 12)', () => {
  const addToEndOf = (episodeId: string): QueueEditAction => ({ kind: 'add_to_end', episodeId });
  const appended = (episodeId: string) => appendQueueEpisode(EMPTY_QUEUE_EDITS, episodeId);

  it('moves any episode but the current one to the end and records it (I37)', () => {
    const moved = applyQueueEdit(['A', 'B', 'C'], 'A', EMPTY_QUEUE_EDITS, addToEndOf('B'));
    assert.deepEqual(moved, { queue: ['A', 'C', 'B'], edits: appended('B') });
    const added = applyQueueEdit(['A', 'B'], 'A', EMPTY_QUEUE_EDITS, addToEndOf('D'));
    assert.deepEqual(added, { queue: ['A', 'B', 'D'], edits: appended('D') });
    // The current episode stays put, and nothing is recorded.
    const current = applyQueueEdit(['A', 'B'], 'A', EMPTY_QUEUE_EDITS, addToEndOf('A'));
    assert.deepEqual(current, { queue: ['A', 'B'], edits: EMPTY_QUEUE_EDITS });
    // With the current episode not queued, every entry moves.
    const unqueued = applyQueueEdit(['A', 'B'], 'Z', EMPTY_QUEUE_EDITS, addToEndOf('A'));
    assert.deepEqual(unqueued, { queue: ['B', 'A'], edits: appended('A') });
  });

  const smart: Playlist = {
    ...makeManualPlaylist([]),
    id: 'pl_smart',
    isSmart: true,
    sortOrder: 'newest_first',
    rules: { ...DEFAULT_SMART_RULES },
  };
  const abc = [
    makeEpisode({ id: 'A', pubDate: NOW }),
    makeEpisode({ id: 'B', pubDate: NOW - MIN }),
    makeEpisode({ id: 'C', pubDate: NOW - 2 * MIN }),
  ];
  const fromEdit = (episodes: Episode[], playlist: Playlist, episodeId: string) => {
    const edited = applyQueueEdit(['A', 'B', 'C'], 'A', EMPTY_QUEUE_EDITS, addToEndOf(episodeId));
    const input: NextEpisodeInput = {
      currentEpisodeId: 'A',
      queueIds: edited.queue,
      queueEdits: edited.edits,
      activePlaylist: playlist,
      episodes,
      podcastsById: { pod_1: makePodcast() },
      priorityPlay: true,
      allowLoop: false,
      nowMs: NOW,
    };
    return input;
  };

  it('plays C next after Add to End on B, with Priority Play on or off (I37)', () => {
    const input = fromEdit(abc, smart, 'B');
    assert.deepEqual(input.queueIds, ['A', 'C', 'B']);
    assert.equal(resolveNextEpisode(input).nextId, 'C');
    assert.equal(resolveNextEpisode({ ...input, priorityPlay: false }).nextId, 'C');
    // B keeps its place at the end through a Priority Play refresh, and plays after C.
    assert.equal(resolveNextEpisode({ ...input, currentEpisodeId: 'C' }).nextId, 'B');
  });

  it('plays a played Starred entry when its turn comes after Add to End (I37)', () => {
    const starred = createBuiltInPlaylists().find((pl) => pl.id === 'pl_starred')!;
    const episodes = abc.map((ep) => ({ ...ep, isStarred: true, isPlayed: ep.id === 'B' }));
    // Without a placement too: Starred takes played episodes, so B plays in order (round 21).
    const untouched = { ...fromEdit(episodes, starred, 'B'), queueIds: ['A', 'B', 'C'] };
    assert.equal(resolveNextEpisode({ ...untouched, queueEdits: EMPTY_QUEUE_EDITS }).nextId, 'B');
    for (const priorityPlay of [true, false]) {
      const input = { ...fromEdit(episodes, starred, 'B'), priorityPlay };
      assert.equal(resolveNextEpisode(input).nextId, 'C');
      assert.equal(resolveNextEpisode({ ...input, currentEpisodeId: 'C' }).nextId, 'B');
    }
  });

  it('records the edits made during a load by the same rule, on the loaded queue (I37)', () => {
    const moved = replayQueueEdits(['A', 'B', 'C'], 'A', [addToEndOf('B')]);
    assert.deepEqual(moved, { queue: ['A', 'C', 'B'], edits: appended('B') });
    // An edit of the loading episode is recorded as it is (the commit consumes placements).
    const removed = replayQueueEdits(['A', 'B'], 'A', [{ kind: 'remove', episodeId: 'A' }]);
    assert.deepEqual(removed.edits.removedIds, ['A']);
  });

  const podcastA = makePodcast({
    id: 'pod_a',
    settings: { ...DEFAULT_PODCAST_SETTINGS, autoDeletePlayed: 'immediately' },
  });
  const finishedA = makeEpisode({
    id: 'A',
    podcastId: 'pod_a',
    isPlayed: true,
    playedAt: NOW,
    downloadStatus: 'downloaded',
    localFileUri: 'file:///A.mp3',
  });
  const cleanedUp = (shield: string[]) =>
    selectEpisodesForRetentionCleanup(podcastA, [finishedA], DEFAULT_GLOBAL_SETTINGS, null, NOW)
      .filter((id) => !shield.includes(id));

  it('cleans up a finished episode kept current once another episode commits (I36)', () => {
    // Continuous Play off: A ends and stays current, so its completion keeps its file.
    const atEnd = completionRetentionShield({
      outcome: 'stop',
      currentId: 'A',
      pendingId: null,
      nextId: null,
      queueIds: ['A'],
    });
    assert.deepEqual(cleanedUp(atEnd), []);
    // B from another show commits: A's show is cleaned with the shield read now.
    const replaced = { replaced: finishedA, startedId: 'B', automatic: false };
    assert.equal(replacedEpisodeCleanup(replaced), 'pod_a');
    const afterB = completionRetentionShield({
      outcome: 'stop',
      currentId: 'B',
      pendingId: 'B',
      nextId: null,
      queueIds: ['B'],
    });
    assert.deepEqual(cleanedUp(afterB), ['A']);
  });

  it('owes no cleanup for a restart, an auto-advance or an unplayed episode (I36)', () => {
    const owed = (replaced: Episode | undefined, startedId: string, automatic = false) =>
      replacedEpisodeCleanup({ replaced, startedId, automatic });
    assert.equal(owed(finishedA, 'A'), null);
    assert.equal(owed(finishedA, 'B', true), null);
    assert.equal(owed({ ...finishedA, isPlayed: false }, 'B'), null);
    assert.equal(owed(undefined, 'B'), null);
  });
});

describe('store wiring for round 11 (I35, I36)', () => {
  const root = path.resolve(__dirname, '../../..');
  const storeSrc = fs.readFileSync(path.join(root, 'src/store/usePineStore.ts'), 'utf8');
  const sliceFrom = (marker: string, length: number) => {
    const at = storeSrc.indexOf(marker);
    assert.ok(at !== -1, `${marker} must exist`);
    return storeSrc.slice(at, at + length);
  };

  it('records a live edit and a load replay by the visible queue (I35, I37)', () => {
    const edit = sliceFrom('const editQueue = (action: QueueEditAction) => {', 900);
    // Add to End on the current episode changes, records and logs nothing (I37).
    const noop =
      "if (action.kind === 'add_to_end' && action.episodeId === currentEpisodeId) return;";
    assert.ok(edit.indexOf(noop) !== -1 && edit.indexOf(noop) < edit.indexOf('appendQueueEditLog'));
    const applied = 'applyQueueEdit(queueEpisodeIds, currentEpisodeId, queueEdits, action)';
    assert.ok(edit.includes(applied));
    assert.ok(edit.includes('queueEdits = edited.edits;'));
    const replay = 'const replayed = replayQueueEdits(queueIds!, episodeId, editsDuringLoad);';
    const commit = sliceFrom(replay, 300);
    assert.ok(commit.includes('options?.keepQueueEdits ? queueEdits : replayed.edits,'));
  });

  it('cleans up the replaced episode only after the commit (I36)', () => {
    const commit = sliceFrom('const replacedId = get().playback.currentEpisodeId;', 3000);
    const committed = commit.indexOf('currentEpisodeId: episodeId,');
    const cleanup = commit.indexOf('cleanupReplacedEpisode(replacedId, episodeId,');
    assert.ok(committed !== -1 && cleanup > committed);
    const hook = sliceFrom('const cleanupReplacedEpisode = (', 900);
    assert.ok(hook.includes("outcome: 'stop',"));
    assert.ok(hook.includes('runRetentionCleanupQuietly(podcastId, shield).catch(() => {});'));
  });
});

describe('a saved end holds for saving, not for the live marker (rounds 12, 13)', () => {
  const SEC = 1_000;
  // Skip Outro paused at 9:00; the completion saved the end at 10:00 (a 10:00 recording).
  const hold = { episodeId: 'A', generation: 3, positionMs: 600 * SEC, durationMs: 600 * SEC };
  const status = (positionMs: number, isPlaying = false, generation = 3) => ({
    episodeId: 'A',
    generation,
    positionMs,
    isPlaying,
  });
  const save = (h: typeof hold | null, positionMs: number, durationMs: number, generation = 3) =>
    progressForSave(h, { episodeId: 'A', generation, positionMs, durationMs });

  it('saves the end through every write after a late paused status (I38)', () => {
    // The late pause at 9:00 keeps the hold; the live marker follows the player.
    const held = holdAfterStatus(hold, status(540 * SEC));
    assert.equal(held, hold);
    const end = { positionMs: 600 * SEC, durationMs: 600 * SEC };
    // Periodic (status position), background and switch writes (the live marker): the end.
    assert.deepEqual(save(held, 540 * SEC, 600 * SEC), end);
    assert.deepEqual(save(held, 540 * SEC, 0), end);
  });

  it('seeks Skip Backward from the real position, and saves that, as base does (I39 F1)', () => {
    // The live marker is the player's 9:00, so a 15 s Skip Backward goes to 8:45.
    const marker = 540 * SEC;
    const target = marker - 15 * SEC;
    assert.equal(target, 525 * SEC);
    // The seek ends the hold (moveLiveMarker), and 8:45 is saved.
    const saved = save(null, target, 600 * SEC);
    assert.deepEqual(saved, { positionMs: 525 * SEC, durationMs: 600 * SEC });
  });

  it('writes a longer feed duration as the end of itself (I39 F2)', () => {
    // A 10:30 feed duration over a 10:00 recording: the end and the duration are 10:30.
    const feed = { ...hold, positionMs: 630 * SEC, durationMs: 630 * SEC };
    const end = { positionMs: 630 * SEC, durationMs: 630 * SEC };
    assert.deepEqual(save(feed, 540 * SEC, 600 * SEC), end); // periodic, at 9:00 of 10:00
    assert.deepEqual(save(feed, 600 * SEC, 600 * SEC), end); // background, at 10:00 of 10:00
  });

  it('ends the hold on a resume or another load, and leaves other writes alone', () => {
    assert.equal(holdAfterStatus(hold, status(0, true)), null);
    assert.equal(holdAfterStatus(hold, status(1_000, false, 4)), null);
    assert.equal(holdAfterStatus(null, status(1_000)), null);
    assert.deepEqual(save(hold, 1_000, 600 * SEC, 4), { positionMs: 1_000, durationMs: 600 * SEC });
    const other = progressForSave(hold, {
      episodeId: 'B',
      generation: 3,
      positionMs: 1_000,
      durationMs: 0,
    });
    assert.deepEqual(other, { positionMs: 1_000, durationMs: 0 });
  });

  it('routes every write of the current position through the hold (store)', () => {
    const root = path.resolve(__dirname, '../../..');
    const storeSrc = fs.readFileSync(path.join(root, 'src/store/usePineStore.ts'), 'utf8');
    const from = (marker: string, length: number) => {
      const at = storeSrc.indexOf(marker);
      assert.ok(at !== -1, `${marker} must exist`);
      return storeSrc.slice(at, at + length);
    };
    // The live marker follows the player; only the hold decides what is saved.
    const listener = from('savedEndHold = holdAfterStatus(savedEndHold, { ...status', 2200);
    assert.ok(listener.includes('latestPlaybackPosMs = status.positionMs;'));
    assert.equal((storeSrc.match(/latestPlaybackPosMs = /g) ?? []).length, 3);
    const periodic = from('const periodic = positionForSave(ep.id, status.positionMs', 700);
    assert.ok(periodic.includes('Math.abs(periodic.positionMs - lastPersistedPosMs) >= 3500'));
    assert.ok(periodic.includes('periodic.durationMs,'));
    const background = from('handleAppBackground: () => {', 1000);
    assert.ok(background.includes('const save = positionForSave(ep.id, live.positionMs'));
    assert.ok(background.includes('Math.abs(save.positionMs - lastPersistedPosMs) >= 500'));
    // A dropped load flushes before its generation goes, so the hold still matches.
    const dropped = from('const clearDroppedLoad = (reqId: number) => {', 700);
    assert.ok(dropped.includes('saveAndClearPlaybackGeneration();'));
    const save = from('const saveAndClearPlaybackGeneration = () => {', 600);
    const flushed = save.indexOf('commitCurrentPositionToEpisodesList(');
    assert.ok(flushed !== -1 && flushed < save.indexOf('clearPlaybackGeneration();'));
    assert.ok(from('  const seekCurrentTo = async', 900).includes('moveLiveMarker(clamped);'));
    // A seek of the podcast goes through seekCurrentTo; one while YouTube plays inline goes to the video.
    assert.ok(from('    seekToMs: (positionMs) => {', 300).includes('return seekCurrentTo(positionMs, false);'));
  });
});

describe('gPodder and cleared loads keep the saved end (round 14)', () => {
  const SEC = 1_000;
  // Skip Outro paused A at 9:00; the completion saved the end at 10:00 under item 3.
  const hold = { episodeId: 'A', generation: 3, positionMs: 600 * SEC, durationMs: 600 * SEC };
  const asSaved = (h: typeof hold | null, generation: number) => {
    const save = progressForSave(h, {
      episodeId: 'A',
      generation,
      positionMs: 540 * SEC,
      durationMs: 600 * SEC,
    });
    return [Math.round(save.positionMs / SEC), Math.round(save.durationMs / SEC)];
  };

  it('keeps 600/600 in the gPodder action of the automatic fallback start (I40)', () => {
    // The switch flushes A while item 3 is still the live one.
    assert.deepEqual(asSaved(hold, 3), [600, 600]);
  });

  it('keeps the end after the fallback load fails or is cancelled (I41)', () => {
    // Both paths clear the native load: the generation goes to 0, and the hold moves with it.
    const cleared = holdForClearedLoad(hold, { episodeId: 'A', generation: 3 });
    assert.deepEqual(cleared, { ...hold, generation: 0 });
    // A later background write saves 600 of 600, so a replay of A starts at 0, as on base.
    assert.deepEqual(asSaved(cleared, 0), [600, 600]);
    const saved = { positionMs: 600 * SEC, durationMs: 600 * SEC, isPlayed: true };
    assert.equal(resolveResumePositionMs(saved), 0);
    // Before round 14 the hold stayed on item 3 and the write saved 540.
    assert.deepEqual(asSaved(hold, 0), [540, 600]);
  });

  it('leaves a hold of another load or episode as it is (I41)', () => {
    assert.equal(holdForClearedLoad(hold, { episodeId: 'A', generation: 4 }), hold);
    assert.equal(holdForClearedLoad(hold, { episodeId: 'B', generation: 3 }), hold);
    assert.equal(holdForClearedLoad(null, { episodeId: 'A', generation: 3 }), null);
  });

  it('routes gPodder play actions and every generation reset through the hold (store)', () => {
    const root = path.resolve(__dirname, '../../..');
    const storeSrc = fs.readFileSync(path.join(root, 'src/store/usePineStore.ts'), 'utf8');
    const play = storeSrc.slice(storeSrc.indexOf('const enqueueGPodderPlay = ('), undefined);
    assert.ok(play.slice(0, 600).includes('positionForSave(episode.id, positionMs, durationMs)'));
    // Three live-position actions: an external pause, the switch and a pause in the app.
    assert.equal((storeSrc.match(/enqueueGPodderPlay\(/g) ?? []).length, 3);
    assert.ok(storeSrc.includes('enqueueGPodderPlay(outPod, outgoing, outLive.positionMs'));
    // The generation goes to 0 only through clearPlaybackGeneration, which carries the hold
    // (the other match is the declaration). Three failure paths share the save helper.
    // A refused play and a vanished episode each clear their own generation.
    assert.equal((storeSrc.match(/activePlaybackGen = 0;/g) ?? []).length, 2);
    assert.equal((storeSrc.match(/clearPlaybackGeneration\(\);/g) ?? []).length, 3);
    assert.equal((storeSrc.match(/saveAndClearPlaybackGeneration\(\);/g) ?? []).length, 3);
    const clear = storeSrc.slice(storeSrc.indexOf('function clearPlaybackGeneration()'), undefined);
    assert.ok(clear.slice(0, 300).includes('holdForClearedLoad(savedEndHold, live)'));
  });
});

describe('a saved end and an Archive held end compose (merge with heldEnd)', () => {
  const HOUR = 3_600_000;
  const savedEnd = { episodeId: 'e', generation: 3, positionMs: HOUR, durationMs: HOUR };
  const write = { episodeId: 'e', generation: 3, positionMs: 50 * 60_000, durationMs: 58 * 60_000 };
  const heldAt = (endMs: number, save: { positionMs: number; durationMs: number }) =>
    positionToSave({ episodeId: 'e', endMs }, 'e', save.positionMs, save.durationMs);

  it('never lets one end undo the other', () => {
    const save = progressForSave(savedEnd, write);
    assert.deepEqual(save, { positionMs: HOUR, durationMs: HOUR });
    // A shorter held end keeps the saved end; a longer one wins.
    assert.equal(heldAt(58 * 60_000, save), HOUR);
    assert.equal(heldAt(61 * 60_000, save), 61 * 60_000);
    // With the saved end released, the held end alone still saves the end.
    assert.equal(heldAt(HOUR, progressForSave(null, write)), HOUR);
  });

  it('applies both holds in every save, the saved end first (store)', () => {
    const root = path.resolve(__dirname, '../../..');
    const storeSrc = fs.readFileSync(path.join(root, 'src/store/usePineStore.ts'), 'utf8');
    const at = storeSrc.indexOf('const commitCurrentPositionToEpisodesList = (');
    const commit = storeSrc.slice(at, at + 1000);
    const saved = commit.indexOf('positionForSave(episodeId, livePositionMs, known)');
    const held = commit.indexOf('positionToSave(heldEnd, episodeId, save.positionMs');
    assert.ok(saved !== -1 && saved < held);
    const persistAt = storeSrc.indexOf('const persistEpisodePosition = (');
    const persist = storeSrc.slice(persistAt, persistAt + 500);
    assert.ok(persist.includes('positionToSave(heldEnd, ep.id, livePositionMs'));
    // Every database position write goes through `persistEpisodePosition`.
    const writes = storeSrc.match(/PineDatabase\.updateEpisodePlaybackPosition\(/g) ?? [];
    assert.equal(writes.length, 1);
    // A jump's immediate save sees the saved-end hold after this status.
    const listener = storeSrc.slice(storeSrc.indexOf('audioController.setStatusListener('));
    const savedHold = listener.indexOf('savedEndHold = holdAfterStatus(savedEndHold');
    assert.ok(savedHold !== -1 && savedHold < listener.indexOf('heldEnd = heldEndAfterStatus('));
  });
});

describe('merge review fixes (M1 to M6)', () => {
  const root = path.resolve(__dirname, '../../..');
  const storeSrc = fs.readFileSync(path.join(root, 'src/store/usePineStore.ts'), 'utf8');
  const sliceFrom = (marker: string, length: number, from = 0) => {
    const at = storeSrc.indexOf(marker, from);
    assert.ok(at !== -1, `${marker} must exist`);
    return storeSrc.slice(at, at + length);
  };
  const playAt = storeSrc.indexOf('playEpisode: async (episodeId, options) =>');

  it('ends a saved end too when a listener seek ends a held end, before saving (M1)', () => {
    const jump = sliceFrom('if (held && !heldEnd) {', 400);
    const commit = jump.indexOf('commitCurrentPositionToEpisodesList(');
    const released = jump.indexOf('if (savedEndHold?.episodeId === ep.id) savedEndHold = null;');
    assert.ok(released !== -1 && released < commit);
    // Not the live marker: the gPodder mark of a manual Mark Played stays held.
    assert.equal(jump.slice(0, commit).includes('moveLiveMarker'), false);
  });

  it('lets a key change keep a library play; the removed stream cannot advance (M2)', () => {
    const clear = sliceFrom('const clearCurrentEpisode = (supersedeLoads = true) =>', 200);
    const both = 'if (supersedeLoads) {\n      noteListenerAction();\n      supersedePendingPlays();';
    assert.ok(clear.includes(both));
    const marks = { generation: 2, playRequest: 4, listenerAction: 6 };
    const ended = { episodeId: 'S', playLoadingAtEnd: false, atEnd: marks, now: marks };
    assert.equal(completionMayAdvance({ ...ended, currentEpisodeId: null }), false);
  });

  it('checks a restored copy link again after the Wi-Fi wait, before the load (M3)', () => {
    const play = sliceFrom('playEpisode: async (episodeId, options) =>', 12000);
    const wifi = play.indexOf('if (!isLocal && !(await streamAllowedNow(dropped))) return;');
    const stale = "if (restored && currentArchiveLink(restored).kind === 'stale') return;";
    const recheck = play.indexOf(stale);
    const load = play.indexOf('loadRes = await audioController.loadAndPlay(playParams);');
    assert.ok(wifi !== -1 && wifi < recheck && recheck < load);
    // No wait between the check and the load.
    assert.equal(play.slice(recheck, load).includes('await '), false);
  });

  it('checks the fallback link again after the Wi-Fi wait, before the load (M3)', () => {
    const fallback = sliceFrom('const answer = await usePineNotesStore', 1400, playAt);
    const wifi = fallback.indexOf('(await streamAllowedNow(dropped))');
    const fresh = fallback.indexOf(
      "const fresh = currentArchiveLink(answer).kind === 'ok' && !dropped();"
    );
    const gate = fallback.indexOf('if (archivedUrl && allowed && fresh && reqId');
    const load = fallback.indexOf('loadRes = await audioController.loadAndPlay({');
    assert.ok(wifi !== -1 && wifi < fresh && fresh < gate && gate < load);
    assert.equal(fallback.slice(fresh, load).includes('await '), false);
  });

  it('reloads a dead Archive source with its Notes clip end (M4)', () => {
    const reload = sliceFrom('const loadDeadArchiveSourceAgain = async (ep: Episode)', 1000);
    assert.ok(reload.includes('const startPositionMs = seekedMs ?? lastMs;'));
    const kept = 'resumeClipEndMs(playback.clipEndMs, startPositionMs) : null;';
    assert.ok(reload.includes(`clipEpisodeId === ep.id ? ${kept}`));
    assert.ok(reload.includes('clipEndMs: clipEndMs ?? undefined,'));
  });

  it('keeps Add to End on the current episode from touching it (M5)', () => {
    const add = sliceFrom('addToQueueEnd: (episodeId) => {', 250);
    const guard = add.indexOf('if (episodeId !== get().playback.currentEpisodeId) {');
    assert.ok(guard !== -1 && guard < add.indexOf('editQueue('));
    assert.ok(guard < add.indexOf('touchQueuedEpisode('));
  });

  it('keeps the gPodder mark and the saved end through a refused replay (M6)', () => {
    const marker = sliceFrom('function moveLiveMarker(positionMs: number, keepHolds = false)', 300);
    const kept = marker.indexOf('if (keepHolds) return;');
    assert.ok(kept !== -1 && kept < marker.indexOf('savedEndHold = null;'));
    assert.ok(kept < marker.indexOf('releaseGPodderMark('));
    const refused = sliceFrom('const stopForRefusedPlay = (message: string) =>', 900);
    const sync = 'syncLivePlaybackRef(currentEpisodeId, positionMs, live.durationMs, undefined,';
    assert.ok(refused.includes(`${sync} true);`));
    // Only the refused replay keeps them: every other caller still moves the marker.
    assert.equal(storeSrc.match(/syncLivePlaybackRef\([^;]*, true\);/g)?.length, 1);
  });
});

describe('Skip Outro echoes keep the saved end (round 15 I42)', () => {
  const SEC = 1_000;
  // Skip Outro paused A at 9:00 under item 3; the completion then saved the end at 10:00.
  const hold = { episodeId: 'A', generation: 3, positionMs: 600 * SEC, durationMs: 600 * SEC };
  const playing = { episodeId: 'A', generation: 3, isPlaying: true };

  it('keeps the hold through a playing echo of Skip Outro own pause (I42)', () => {
    // The playing status was queued before the pause landed, and arrives after the completion.
    const kept = holdAfterStatus(hold, { ...playing, selfPauseEcho: true });
    assert.equal(kept, hold);
    // A dropped-load commit clears the load: the hold goes with it, and the write saves the end.
    const cleared = holdForClearedLoad(kept, { episodeId: 'A', generation: 3 });
    const save = progressForSave(cleared, {
      episodeId: 'A',
      generation: 0,
      positionMs: 540 * SEC,
      durationMs: 600 * SEC,
    });
    assert.deepEqual(save, { positionMs: 600 * SEC, durationMs: 600 * SEC });
  });

  it('still ends the hold on a real playing status (I42)', () => {
    assert.equal(holdAfterStatus(hold, playing), null);
    assert.equal(holdAfterStatus(hold, { ...playing, selfPauseEcho: false }), null);
  });

  it('reads the echo once per status (store)', () => {
    const root = path.resolve(__dirname, '../../..');
    const storeSrc = fs.readFileSync(path.join(root, 'src/store/usePineStore.ts'), 'utf8');
    // One place reads the pending self pause, before the hold rule; the handler gets it.
    assert.equal((storeSrc.match(/selfPauseGen === status\.generation/g) ?? []).length, 1);
    const listener = storeSrc.slice(storeSrc.indexOf('audioController.setStatusListener('));
    const echoAt = listener.indexOf('const selfPauseEcho = selfPausePending && status.isPlaying;');
    const holdAt = listener.indexOf('holdAfterStatus(savedEndHold, { ...status, selfPauseEcho })');
    assert.ok(echoAt > 0 && holdAt > echoAt);
    assert.ok(listener.includes('effectiveDuration,\n      selfPausePending\n    );'));
  });
});

/** A hold set by a played mark of `episodeId` whose write landed with nothing in between. */
function heldOn(episodeId: string): GPodderMarkHold {
  const hold = new GPodderMarkHold();
  hold.commit(hold.ticket(1), { episodeId, generation: 1, holds: true });
  return hold;
}

/** The hold after one status of a held episode. */
function heldAfter(episodeId: string, status: MarkHoldStatus): string | null {
  const hold = heldOn(episodeId);
  hold.afterStatus(status);
  return hold.heldEpisodeId;
}

describe('gPodder mark holds and Loop Lists wraps (round 16)', () => {
  const SEC = 1_000;
  const at = (positionS: number, durationS: number) => ({
    positionMs: positionS * SEC,
    durationMs: durationS * SEC,
  });

  it('keeps the mark as the only action after Mark Played & Play Next at 0:30 (I44)', () => {
    // The mark reports 600/600 and holds A; A keeps playing until the switch.
    const tick = { episodeId: 'A', isPlaying: true, wasPlaying: true, selfPauseEcho: false };
    const held = heldAfter('A', tick);
    assert.equal(held, 'A');
    // The switch's flush of A's live 30/600 sends nothing, so the mark's 600/600 stays.
    assert.equal(gpodderPlaySeconds(held, 'A', at(30, 600)), null);
    // The next episode reports as usual.
    assert.deepEqual(gpodderPlaySeconds(held, 'B', at(5, 900)), { positionSec: 5, totalSec: 900 });
  });

  it('reports a replay of a played episode at its live position, as base does (I44)', () => {
    // A resume (or a new load of A, which moves the live marker) ends the hold.
    const resume = { episodeId: 'A', isPlaying: true, wasPlaying: false, selfPauseEcho: false };
    const held = heldAfter('A', resume);
    assert.equal(held, null);
    assert.deepEqual(gpodderPlaySeconds(held, 'A', at(300, 600)), {
      positionSec: 300,
      totalSec: 600,
    });
    // Skip Outro's echo is no resume; a status of another episode leaves the hold.
    assert.equal(heldAfter('A', { ...resume, selfPauseEcho: true }), 'A');
    assert.equal(heldAfter('A', { ...resume, episodeId: 'B' }), 'A');
  });

  it('never sends 0/0 for an unknown duration (I44)', () => {
    const save = progressForSave(null, { episodeId: 'A', generation: 1, ...at(30, 0) });
    assert.deepEqual(gpodderPlaySeconds(null, 'A', save), { positionSec: 30, totalSec: 0 });
  });

  it('holds and releases the mark in the store (I44)', () => {
    const root = path.resolve(__dirname, '../../..');
    const storeSrc = fs.readFileSync(path.join(root, 'src/store/usePineStore.ts'), 'utf8');
    assert.ok(!storeSrc.includes('reportedPlayProgress'));
    const play = storeSrc.slice(storeSrc.indexOf('const enqueueGPodderPlay = ('), undefined);
    assert.ok(play.slice(0, 600).includes('gpodderPlaySeconds(gpodderMarkHold.heldEpisodeId'));
    const mark = storeSrc.slice(storeSrc.indexOf('setEpisodePlayed: async (episodeId'));
    const hold = mark.slice(mark.indexOf('const isCurrent = get().playback.currentEpisodeId'));
    assert.ok(hold.slice(0, 700).includes('gpodderMarkHold.commit(markTicket, {'));
    assert.ok(hold.slice(0, 700).includes('releaseGPodderMark(episodeId);'));
    // A live-marker move of that episode (a seek, a load of it) releases it, as do a start or
    // a resume, Mark Unplayed and Undo of a delete.
    const move = storeSrc.slice(storeSrc.indexOf('function moveLiveMarker('));
    assert.ok(move.slice(0, 250).includes('releaseGPodderMark(latestPlaybackEpisodeId);'));
    const sync = storeSrc.slice(storeSrc.indexOf('const syncLivePlaybackRef = ('));
    const syncBody = sync.slice(0, 400);
    const setsEpisode = syncBody.indexOf('latestPlaybackEpisodeId = episodeId;');
    const moves = syncBody.indexOf('moveLiveMarker(positionMs, keepHolds);');
    assert.ok(setsEpisode > 0 && moves > setsEpisode);
    assert.ok(storeSrc.includes('gpodderMarkHold.afterStatus(markStatus);'));
    assert.ok(storeSrc.includes('releaseGPodderMark(restored.id);'));
  });

  const show = makePodcast({ id: 'show' });

  it('never restarts the episode that just ended on a wrap (I45)', () => {
    // A one-episode show; the fallback appended U1 and U2, both played; S1 ends after the wrap.
    const episodes = ['S1', 'U1', 'U2'].map((id) =>
      makeEpisode({ id, podcastId: 'show', isPlayed: true })
    );
    const ended: NextEpisodeInput = {
      currentEpisodeId: 'S1',
      queueIds: ['S1', 'U1', 'U2'],
      queueEdits: EMPTY_QUEUE_EDITS,
      activePlaylist: undefined,
      episodes,
      podcastsById: { show },
      priorityPlay: false,
      allowLoop: true,
      loopLists: true,
      wrapped: true,
      unplayedOnlyIds: new Set(['U1', 'U2']),
      nowMs: NOW,
    };
    const pick = resolveContinuousNext(ended, { playlists: createBuiltInPlaylists() });
    assert.equal(pick.nextId, null);
    assert.equal(pick.looped, false);
    // A placed U1 is the listener's choice and still plays.
    const placed = { ...EMPTY_QUEUE_EDITS, appendedIds: ['U1'] };
    assert.equal(resolveNextEpisode({ ...ended, queueEdits: placed }).nextId, 'U1');
  });

  const downloaded = createBuiltInPlaylists().find((pl) => pl.id === 'pl_downloaded')!;
  // The Downloaded list A, B, C with Priority Play and Loop Lists; A and B played, C ends.
  // A's download was deleted mid-list.
  const listEpisodes = [
    makeEpisode({ id: 'A', podcastId: 'show', isPlayed: true }),
    makeEpisode({ id: 'B', podcastId: 'show', isPlayed: true, downloadStatus: 'downloaded' }),
    makeEpisode({ id: 'C', podcastId: 'show', isPlayed: true, downloadStatus: 'downloaded' }),
  ];
  const onDownloaded: NextEpisodeInput = {
    currentEpisodeId: 'C',
    queueIds: ['A', 'B', 'C'],
    queueEdits: EMPTY_QUEUE_EDITS,
    activePlaylist: downloaded,
    episodes: listEpisodes,
    podcastsById: { show },
    priorityPlay: true,
    allowLoop: true,
    loopLists: true,
    nowMs: NOW,
  };

  it('wraps to an entry still in the smart playlist, not a deleted download (I46)', () => {
    const pick = resolveNextEpisode(onDownloaded);
    assert.deepEqual([pick.nextId, pick.looped], ['B', true]);
    // The wrapped walk passes it too.
    const walk = { ...onDownloaded, currentEpisodeId: 'C', queueIds: ['C', 'A', 'B'] };
    assert.equal(resolveNextEpisode({ ...walk, wrapped: true, allowLoop: false }).nextId, 'B');
  });

  it('keeps placements, manual playlists and show queues as they were (I46)', () => {
    const placed = { ...EMPTY_QUEUE_EDITS, appendedIds: ['A'] };
    assert.equal(resolveNextEpisode({ ...onDownloaded, queueEdits: placed }).nextId, 'A');
    const manual = { ...onDownloaded, activePlaylist: makeManualPlaylist(['A', 'B', 'C']) };
    assert.equal(resolveNextEpisode(manual).nextId, 'A');
    const showQueue = { ...onDownloaded, activePlaylist: undefined, priorityPlay: false };
    assert.equal(resolveNextEpisode(showQueue).nextId, 'A');
  });
});

describe('gPodder marks use the best known duration and plays release them (round 17)', () => {
  const SEC = 1_000;

  it('reports 600/600 for a manual mark with no feed duration at 0:30 of 600 (I47)', () => {
    const episode = { positionMs: 20 * SEC, durationMs: 0 };
    const live = { positionMs: 30 * SEC, durationMs: 600 * SEC };
    const durations = liveMarkDurations(episode, live);
    assert.deepEqual(durations, { recordDurationMs: 600 * SEC, reportDurationMs: 600 * SEC });
    // The played record takes the player's duration, as the feed gives none: it saves the end.
    const mark = playedMarkPosition({
      episode: { ...episode, durationMs: durations.recordDurationMs },
      livePositionMs: live.positionMs,
      liveDurationMs: live.durationMs,
      preservePosition: false,
      trigger: 'manual',
    });
    const end = { positionMs: 600 * SEC, durationMs: 600 * SEC };
    assert.deepEqual(mark, { ...end, movesLivePosition: false });
    const mine = { played: true, isLive: true, preservePosition: false, reportedTotalSec: 600 };
    assert.equal(markHoldsPlayActions(mine), true);
    // A longer feed duration wins.
    const longer = liveMarkDurations({ positionMs: 0, durationMs: 620 * SEC }, live);
    assert.deepEqual(longer, { recordDurationMs: 620 * SEC, reportDurationMs: 620 * SEC });
  });

  it('sets no hold when no duration is known at all (I47)', () => {
    const none = { positionMs: 0, durationMs: 0 };
    assert.deepEqual(liveMarkDurations(none, none), { recordDurationMs: 0, reportDurationMs: 0 });
    const mark = { played: true, isLive: true, preservePosition: false, reportedTotalSec: 0 };
    assert.equal(markHoldsPlayActions(mark), false);
    // So the switch's flush still reports the live point, as on round 16.
    const save = progressForSave(null, {
      episodeId: 'A',
      generation: 1,
      positionMs: 30 * SEC,
      durationMs: 0,
    });
    assert.deepEqual(gpodderPlaySeconds(null, 'A', save), { positionSec: 30, totalSec: 0 });
    // Nor does a threshold mark, another episode's mark or Mark Unplayed hold.
    const known = { ...mark, reportedTotalSec: 600 };
    assert.equal(markHoldsPlayActions({ ...known, preservePosition: true }), false);
    assert.equal(markHoldsPlayActions({ ...known, isLive: false }), false);
    assert.equal(markHoldsPlayActions({ ...known, played: false }), false);
  });

  it('reports 90/600 after a mark, a pause and an in-app resume within 5 s (I47)', () => {
    // The in-app resume marks the player playing before its status arrives, so the status
    // rule alone keeps the hold: the resume itself releases it.
    const resumed = { episodeId: 'A', isPlaying: true, wasPlaying: true, selfPauseEcho: false };
    assert.equal(heldAfter('A', resumed), 'A');
    const pausedAt90 = { positionMs: 90 * SEC, durationMs: 600 * SEC };
    assert.deepEqual(gpodderPlaySeconds(null, 'A', pausedAt90), { positionSec: 90, totalSec: 600 });
  });

  it('releases the hold in every explicit play and marks with the best duration (store)', () => {
    const root = path.resolve(__dirname, '../../..');
    const storeSrc = fs.readFileSync(path.join(root, 'src/store/usePineStore.ts'), 'utf8');
    const toggle = storeSrc.slice(storeSrc.indexOf('togglePlayPause: async (options) => {'));
    const resume = toggle.slice(toggle.indexOf('releaseGPodderMark(epId);'));
    assert.ok(toggle.indexOf('releaseGPodderMark(epId);') > 0);
    assert.ok(resume.slice(0, 120).includes('audioController.play();'));
    // Native remote plays (lock screen, headset, CarPlay, Android Auto) arrive as a resume.
    const externalResume = "if (transition !== 'external_resume') return;";
    const external = storeSrc.slice(storeSrc.indexOf(externalResume));
    assert.ok(external.slice(0, 200).includes('releaseGPodderMark(ep.id);'));
    // CarPlay's own play commands go through togglePlayPause.
    const carplay = fs.readFileSync(path.join(root, 'src/engine/carplay/carplayBridge.ts'), 'utf8');
    assert.ok(carplay.includes('await live.togglePlayPause();'));
    const mark = storeSrc.slice(storeSrc.indexOf('setEpisodePlayed: async (episodeId'));
    const body = mark.slice(0, 4600);
    const liveManual = "const liveManualMark = played && wasCurrent && trigger === 'manual';";
    assert.ok(body.includes(liveManual));
    assert.ok(body.includes('episode: { ...ep, durationMs: durations.recordDurationMs },'));
    assert.ok(body.includes('Math.max(updated.durationMs || 0, durations.reportDurationMs)'));
  });
});

describe('a mark never guesses a duration or undoes a resume (round 18 I48)', () => {
  const SEC = 1_000;

  it('keeps a stream without any duration from Skip Outro and Notes (F1)', () => {
    // No feed or player duration; Skip Outro 15 s; Mark Played at 0:30.
    const episode = { positionMs: 0, durationMs: 0 };
    const live = { positionMs: 30 * SEC, durationMs: 0 };
    const durations = liveMarkDurations(episode, live);
    assert.deepEqual(durations, { recordDurationMs: 0, reportDurationMs: 30 * SEC });
    const mark = playedMarkPosition({
      episode: { ...episode, durationMs: durations.recordDurationMs },
      livePositionMs: live.positionMs,
      liveDurationMs: live.durationMs,
      preservePosition: false,
      trigger: 'manual',
    });
    assert.equal(mark.durationMs, 0);
    // The playing status at 0:31 has no duration either, so the record's 0 is the one in use.
    const cue = { positionMs: 31 * SEC, skipOutroSeconds: 15 };
    assert.equal(reachesSkipOutro({ ...cue, durationMs: mark.durationMs }), false);
    // Round 17 saved 30 s: Skip Outro fired, and the completion asked for a paid Notes capture.
    assert.equal(reachesSkipOutro({ ...cue, durationMs: 30 * SEC }), true);
    // A manual mark itself never asks for one.
    assert.equal(isListenedForNotes('manual'), false);
    // The gPodder action still reports 30/30.
    const totalSec = Math.round(Math.max(mark.durationMs, durations.reportDurationMs) / SEC);
    assert.equal(totalSec, 30);
  });

  it('keeps Skip Outro as it was for a known duration (F1)', () => {
    const outro = { skipOutroSeconds: 15, durationMs: 600 * SEC };
    assert.equal(reachesSkipOutro({ ...outro, positionMs: 584 * SEC }), false);
    assert.equal(reachesSkipOutro({ ...outro, positionMs: 585 * SEC }), true);
    assert.equal(reachesSkipOutro({ ...outro, skipOutroSeconds: 0, positionMs: 599 * SEC }), false);
    // It needs 5 s of audio before the outro.
    assert.equal(reachesSkipOutro({ ...outro, durationMs: 20 * SEC, positionMs: 19 * SEC }), false);
    assert.equal(reachesSkipOutro({ ...outro, durationMs: 21 * SEC, positionMs: 19 * SEC }), true);
  });

  it('reports 90/600 when a resume comes during the mark write (F2)', () => {
    const hold = new GPodderMarkHold();
    // Mark Played at 0:30 under item 3; its SQLite write is pending.
    const ticket = hold.ticket(3);
    // The in-app resume releases the hold that is not there yet.
    hold.release('A');
    // The write lands: the mark sets no hold, so the pause at 1:30 reports the live point.
    hold.commit(ticket, { episodeId: 'A', generation: 3, holds: true });
    assert.equal(hold.heldEpisodeId, null);
    const pausedAt90 = { positionMs: 90 * SEC, durationMs: 600 * SEC };
    assert.deepEqual(gpodderPlaySeconds(hold.heldEpisodeId, 'A', pausedAt90), {
      positionSec: 90,
      totalSec: 600,
    });
  });

  it('holds after a quiet write, not after a new load or for a non-holding mark (F2)', () => {
    const quiet = new GPodderMarkHold();
    quiet.commit(quiet.ticket(3), { episodeId: 'A', generation: 3, holds: true });
    assert.equal(quiet.heldEpisodeId, 'A');
    const reloaded = new GPodderMarkHold();
    reloaded.commit(reloaded.ticket(3), { episodeId: 'A', generation: 4, holds: true });
    assert.equal(reloaded.heldEpisodeId, null);
    const threshold = new GPodderMarkHold();
    threshold.commit(threshold.ticket(3), { episodeId: 'A', generation: 3, holds: false });
    assert.equal(threshold.heldEpisodeId, null);
  });

  it('reads the ticket before the first await and the cue from the duration in use (store)', () => {
    const root = path.resolve(__dirname, '../../..');
    const storeSrc = fs.readFileSync(path.join(root, 'src/store/usePineStore.ts'), 'utf8');
    const mark = storeSrc.slice(storeSrc.indexOf('setEpisodePlayed: async (episodeId'));
    const ticketAt = mark.indexOf('const markTicket = gpodderMarkHold.ticket(activePlaybackGen);');
    assert.ok(ticketAt > 0 && ticketAt < mark.indexOf('await '));
    const commit = 'gpodderMarkHold.commit(markTicket, { episodeId, generation: activePlaybackGen';
    assert.ok(mark.slice(0, 5600).includes(commit));
    const listener = storeSrc.slice(storeSrc.indexOf('audioController.setStatusListener('));
    const inUse = 'status.durationMs > 0 ? status.durationMs : ep.durationMs;';
    // 1500: the inline YouTube gate (a native status moves nothing while a video plays inline) comes first.
    assert.ok(listener.slice(0, 1500).includes(inUse));
    assert.ok(listener.includes('durationMs: effectiveDuration,\n        skipOutroSeconds:'));
  });
});

describe('a longer player duration and passed Play Next pins (round 19 I49)', () => {
  const SEC = 1_000;

  it('reports the player duration over a shorter feed one, and keeps the feed one (a)', () => {
    // Feed 300 s, player 600 s, Mark Played at 0:30.
    const episode = { positionMs: 0, durationMs: 300 * SEC };
    const live = { positionMs: 30 * SEC, durationMs: 600 * SEC };
    const durations = liveMarkDurations(episode, live);
    assert.deepEqual(durations, { recordDurationMs: 300 * SEC, reportDurationMs: 600 * SEC });
    const mark = playedMarkPosition({
      episode: { ...episode, durationMs: durations.recordDurationMs },
      livePositionMs: live.positionMs,
      liveDurationMs: live.durationMs,
      preservePosition: false,
      trigger: 'manual',
    });
    assert.equal(mark.durationMs, 300 * SEC);
    // The gPodder action: total and position are both 600 s.
    const totalSec = Math.round(Math.max(mark.durationMs, durations.reportDurationMs) / SEC);
    assert.equal(totalSec, 600);
  });

  const show = makePodcast({ id: 'show' });
  const unplayed = createBuiltInPlaylists().find((pl) => pl.id === UNPLAYED_PLAYLIST_ID)!;
  const pinX = { ...EMPTY_QUEUE_EDITS, pinnedIds: ['X'] };

  it('plays a passed Play Next pin right after the current one (b, R2)', () => {
    // Priority Play on [A, X, B, Y]: Play Next X, then the Up Next row Y. Y ends; C is new.
    const episodes = [
      makeEpisode({ id: 'A', podcastId: 'show', pubDate: NOW - 4 * MIN, positionMs: MIN }),
      makeEpisode({ id: 'X', podcastId: 'show', pubDate: NOW - 3 * MIN }),
      makeEpisode({ id: 'B', podcastId: 'show', pubDate: NOW - 2 * MIN }),
      makeEpisode({ id: 'Y', podcastId: 'show', pubDate: NOW - MIN, isPlayed: true }),
      makeEpisode({ id: 'C', podcastId: 'show', pubDate: NOW }),
    ];
    const yEnded: NextEpisodeInput = {
      currentEpisodeId: 'Y',
      queueIds: ['A', 'X', 'B', 'Y'],
      queueEdits: pinX,
      activePlaylist: unplayed,
      episodes,
      podcastsById: { show },
      priorityPlay: true,
      allowLoop: false,
      nowMs: NOW,
    };
    // X goes where the refresh merge puts every Play Next pin, so a second refresh agrees (R2).
    const afterY = resolveNextEpisode(yEnded);
    assert.equal(afterY.nextId, 'X');
    assert.deepEqual(afterY.queueIds, ['A', 'B', 'Y', 'X', 'C']);
    assert.deepEqual(resolveNextEpisode({ ...yEnded, queueIds: afterY.queueIds }), afterY);
    // X ends (its pin consumed): C's turn.
    const xPlayed = episodes.map((ep) => (ep.id === 'X' ? { ...ep, isPlayed: true } : ep));
    const xEnded = { ...yEnded, currentEpisodeId: 'X', queueIds: afterY.queueIds };
    const unpinned = { ...xEnded, episodes: xPlayed, queueEdits: EMPTY_QUEUE_EDITS };
    assert.equal(resolveNextEpisode(unpinned).nextId, 'C');
    // Before round 19 X stayed behind Y: after Y nothing but C, after C nothing.
  });

  it('returns a passed pin in a plain queue too, right after the current one (b, R2)', () => {
    const placements = { playNext: new Set(['X']), appended: new Set(['Z']) };
    const queue = ['A', 'X', 'B', 'Y', 'D', 'Z'];
    const all = () => true;
    assert.deepEqual(returnPassedPins(queue, 'Y', placements, all), ['A', 'B', 'Y', 'X', 'D', 'Z']);
    // After the Play Next entries already ahead, so the listener's Play Next order holds.
    const twoPins = { playNext: new Set(['X', 'P']), appended: new Set<string>() };
    assert.deepEqual(returnPassedPins(['A', 'X', 'Y', 'P', 'D'], 'Y', twoPins, all), [
      'A',
      'Y',
      'P',
      'X',
      'D',
    ]);
    // A removed or deleted pin, an unpinned entry and a pin still ahead stay where they are.
    assert.deepEqual(returnPassedPins(queue, 'Y', placements, () => false), queue);
    const ahead = ['A', 'X', 'Y', 'X'];
    assert.deepEqual(returnPassedPins(ahead, 'Y', placements, all), ahead);
    const noPins = { playNext: new Set<string>(), appended: new Set<string>() };
    assert.deepEqual(returnPassedPins(queue, 'Y', noPins, all), queue);
    // A current episode outside the queue has no history.
    assert.deepEqual(returnPassedPins(queue, 'Q', placements, all), queue);
  });
});

describe('passed Add to Queue entries and fallback ids from the queue (Gemini I50, I51)', () => {
  const show = makePodcast({ id: 'show' });
  const other = makePodcast({ id: 'other' });
  const unplayed = createBuiltInPlaylists().find((pl) => pl.id === UNPLAYED_PLAYLIST_ID)!;
  const appendedZ = { ...EMPTY_QUEUE_EDITS, appendedIds: ['Z'] };
  // Add to Queue Z, then W; the listener tapped W in Up Next (its placement is consumed), and
  // W has just ended.
  const neon: NextEpisodeInput = {
    currentEpisodeId: 'W',
    queueIds: ['A', 'B', 'Z', 'W'],
    queueEdits: appendedZ,
    activePlaylist: unplayed,
    episodes: [
      makeEpisode({ id: 'A', podcastId: 'show', pubDate: NOW - 4 * MIN, positionMs: MIN }),
      makeEpisode({ id: 'B', podcastId: 'show', pubDate: NOW - 3 * MIN }),
      makeEpisode({ id: 'Z', podcastId: 'show', pubDate: NOW - 2 * MIN }),
      makeEpisode({ id: 'W', podcastId: 'show', pubDate: NOW - MIN, isPlayed: true }),
    ],
    podcastsById: { show },
    priorityPlay: true,
    allowLoop: false,
    nowMs: NOW,
  };
  /** The queue after W ends, and the same refresh run again on it. */
  const twice = (input: NextEpisodeInput) => {
    const first = resolveNextEpisode(input);
    const again = resolveNextEpisode({ ...input, queueIds: first.queueIds });
    return { first, again };
  };

  it('plays a passed Add to Queue entry after the current one under Priority Play (I50)', () => {
    const { first, again } = twice(neon);
    assert.equal(first.nextId, 'Z');
    assert.deepEqual(first.queueIds.slice(-2), ['W', 'Z']);
    assert.deepEqual(again.queueIds, first.queueIds);
  });

  it('plays it in a plain show queue too (I50)', () => {
    const plain = { ...neon, activePlaylist: undefined, priorityPlay: false };
    const { first, again } = twice(plain);
    assert.equal(first.nextId, 'Z');
    assert.deepEqual(first.queueIds, ['A', 'B', 'W', 'Z']);
    assert.deepEqual(again.queueIds, first.queueIds);
  });

  it('puts passed pins right after the current one, passed Add to Queue ones last (R2, I50)', () => {
    const placements = { playNext: new Set(['X']), appended: new Set(['Z', 'V']) };
    const queue = ['A', 'X', 'Z', 'Y', 'D', 'V'];
    const returned = returnPassedPins(queue, 'Y', placements, () => true);
    assert.deepEqual(returned, ['A', 'Y', 'X', 'D', 'V', 'Z']);
    assert.deepEqual(returnPassedPins(returned, 'Y', placements, () => true), returned);
    // The same through the plain queue: X is next, then D, V and Z.
    const edits = { ...EMPTY_QUEUE_EDITS, pinnedIds: ['X'], appendedIds: ['Z', 'V'] };
    const plain: NextEpisodeInput = {
      ...neon,
      currentEpisodeId: 'Y',
      queueIds: queue,
      queueEdits: edits,
      activePlaylist: undefined,
      priorityPlay: false,
      episodes: ['A', 'X', 'Z', 'Y', 'D', 'V'].map((id) => makeEpisode({ id, podcastId: 'show' })),
    };
    const { first, again } = twice(plain);
    assert.deepEqual([first.nextId, first.queueIds], ['X', returned]);
    assert.deepEqual(again.queueIds, returned);
  });

  it('leaves a removed entry out (I50)', () => {
    const removed = { ...neon, queueEdits: removeQueueEpisode(appendedZ, 'Z') };
    const pick = resolveNextEpisode(removed);
    assert.equal(pick.nextId, null);
    assert.ok(!pick.queueIds.includes('Z'));
    const placements = { playNext: new Set<string>(), appended: new Set(['Z']) };
    const queue = ['A', 'Z', 'W'];
    assert.deepEqual(returnPassedPins(queue, 'W', placements, (id) => id !== 'Z'), queue);
  });

  // A show sorted newest first: E2 and E1 unplayed, nothing else; the listener starts at E1.
  const e1 = makeEpisode({ id: 'E1', podcastId: 'show', pubDate: NOW - MIN });
  const e2 = makeEpisode({ id: 'E2', podcastId: 'show', pubDate: NOW });
  const looping: NextEpisodeInput = {
    currentEpisodeId: 'E1',
    queueIds: ['E2', 'E1'],
    queueEdits: EMPTY_QUEUE_EDITS,
    activePlaylist: undefined,
    episodes: [e2, { ...e1, isPlayed: true }],
    podcastsById: { show, other },
    priorityPlay: false,
    allowLoop: true,
    loopLists: true,
    nowMs: NOW,
  };
  const context = { playlists: createBuiltInPlaylists() };
  const played = (ids: string[]) =>
    looping.episodes.map((ep) => (ids.includes(ep.id) ? { ...ep, isPlayed: true } : ep));

  it('keeps a show looping when the fallback picks an entry from its history (I51)', () => {
    const afterE1 = resolveContinuousNext(looping, context);
    assert.equal(afterE1.nextId, 'E2');
    assert.equal(afterE1.source, 'unplayed_fallback');
    assert.deepEqual(afterE1.appendedIds, []);
    const run = { ...looping, queueIds: afterE1.queueIds, episodes: played(['E1', 'E2']) };
    const unplayedOnlyIds = new Set(afterE1.appendedIds);
    // E2 ends: Loop Lists wraps to E1.
    const fromE2 = { ...run, currentEpisodeId: 'E2', unplayedOnlyIds };
    const wrap = resolveContinuousNext(fromE2, context);
    assert.deepEqual([wrap.nextId, wrap.looped], ['E1', true]);
    // E1 ends in the wrapped queue: E2 plays again (before Gemini I51, playback stopped).
    const wrapped = { ...run, wrapped: true, unplayedOnlyIds };
    const again = resolveContinuousNext({ ...wrapped, currentEpisodeId: 'E1' }, context);
    assert.equal(again.nextId, 'E2');
    const next = resolveContinuousNext({ ...wrapped, currentEpisodeId: 'E2' }, context);
    assert.equal(next.nextId, 'E1');
  });

  it('marks only the new ids of a mixed snapshot as appended (I51)', () => {
    const o1 = makeEpisode({ id: 'O1', podcastId: 'other', pubDate: NOW - 2 * MIN });
    const mixed = { ...looping, episodes: [...looping.episodes, o1] };
    const pick = resolveContinuousNext(mixed, context);
    assert.equal(pick.nextId, 'E2');
    assert.deepEqual(pick.appendedIds, ['O1']);
    assert.deepEqual(pick.queueIds, ['E1', 'E2', 'O1']);
  });

  it('never replays a fallback entry from another show in a loop (round 10 rule)', () => {
    const o1 = makeEpisode({ id: 'O1', podcastId: 'other', pubDate: NOW - 2 * MIN });
    const allPlayed = [...looping.episodes, o1].map((ep) => ({ ...ep, isPlayed: true }));
    const run: NextEpisodeInput = {
      ...looping,
      queueIds: ['E1', 'E2', 'O1'],
      episodes: allPlayed,
      unplayedOnlyIds: new Set(['O1']),
    };
    const steps: (string | null)[] = [];
    let current = 'O1';
    let wrapped = false;
    for (let i = 0; i < 4; i++) {
      const pick = resolveContinuousNext({ ...run, currentEpisodeId: current, wrapped }, context);
      steps.push(pick.nextId);
      if (!pick.nextId) break;
      wrapped = wrapped || pick.looped;
      current = pick.nextId;
    }
    assert.deepEqual(steps, ['E1', 'E2', 'E1', 'E2']);
  });
});

describe('played entries of smart lists, passed placements of manual lists (round 21)', () => {
  const show = makePodcast({ id: 'show' });
  const builtIn = (id: string) => createBuiltInPlaylists().find((pl) => pl.id === id)!;
  const unplayedList = builtIn(UNPLAYED_PLAYLIST_ID);
  const starred = builtIn('pl_starred');
  const playedList: Playlist = {
    ...unplayedList,
    id: 'pl_played',
    name: 'Played',
    isBuiltIn: false,
    rules: { ...DEFAULT_SMART_RULES, playStatus: 'played' },
  };
  // A, B, C newest first, all played.
  const abc = ['A', 'B', 'C'].map((id, i) =>
    makeEpisode({ id, podcastId: 'show', pubDate: NOW - i * MIN, isPlayed: true, isStarred: true })
  );
  const onList = (playlist: Playlist | undefined, episodes: Episode[]): NextEpisodeInput => ({
    currentEpisodeId: 'A',
    queueIds: ['A', 'B', 'C'],
    queueEdits: EMPTY_QUEUE_EDITS,
    activePlaylist: playlist,
    episodes,
    podcastsById: { show },
    priorityPlay: false,
    allowLoop: false,
    nowMs: NOW,
  });
  /** The check while the advance to `next` loads, on `playlist`. */
  const stillWanted = (next: Episode, playlist: Playlist | undefined) =>
    advanceStillWanted({
      next,
      showSubscribed: true,
      removed: false,
      fromFallback: false,
      listenerActed: false,
      continuousPlay: true,
      sleepTimerExpired: false,
      episodeEndTimerArmed: false,
      placedByListener: false,
      looped: false,
      loopLists: false,
      playlist,
      nowMs: NOW,
    });

  it('advances through a played smart list, and the load check agrees (I52)', () => {
    for (const priorityPlay of [false, true]) {
      const input = { ...onList(playedList, abc), priorityPlay };
      assert.equal(resolveNextEpisode(input).nextId, 'B');
      // Next from B plays the following one too.
      assert.equal(resolveNextEpisode({ ...input, currentEpisodeId: 'B' }).nextId, 'C');
    }
    assert.equal(stillWanted(abc[1], playedList), true);
  });

  it('plays a played next entry of Starred (I52)', () => {
    assert.equal(resolveNextEpisode(onList(starred, abc)).nextId, 'B');
    assert.equal(stillWanted(abc[1], starred), true);
  });

  it('still passes a played entry of an unplayed list or a show queue (I52)', () => {
    const mixed = abc.map((ep) => (ep.id === 'C' ? { ...ep, isPlayed: false } : ep));
    assert.equal(resolveNextEpisode(onList(unplayedList, mixed)).nextId, 'C');
    assert.equal(stillWanted(abc[1], unplayedList), false);
    assert.equal(resolveNextEpisode(onList(undefined, mixed)).nextId, 'C');
    assert.equal(stillWanted(abc[1], undefined), false);
    // Nor does the fallback's entry or an archived one play, whatever the list.
    const fromFallback = { playlist: starred, unplayedOnly: true, nowMs: NOW };
    assert.equal(playsAppPickedEntry(abc[1], fromFallback), false);
    const archived = { ...abc[1], isArchived: true };
    const onStarred = { playlist: starred, unplayedOnly: false, nowMs: NOW };
    assert.equal(playsAppPickedEntry(archived, onStarred), false);
  });

  it('shares one rule between selection and both load checks (store)', () => {
    const root = path.resolve(__dirname, '../../..');
    const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
    const store = read('src/store/usePineStore.ts');
    const wantedNow = store.slice(store.indexOf('const advanceWantedNow = ('));
    assert.ok(wantedNow.slice(0, 1200).includes('playlist: livePlaylist(state),'));
    assert.ok(wantedNow.slice(0, 1300).includes('nowMs: Date.now(),'));
    const selection = read('src/engine/playback/queueSelection.ts');
    const list = '{ playlist: input.activePlaylist, unplayedOnly, nowMs: input.nowMs }';
    assert.ok(selection.includes(list));
    assert.ok(selection.includes('return playsAppPickedEntry(episode, list);'));
    const transitions = read('src/engine/playback/playbackTransitions.ts');
    const check = 'playsAppPickedEntry(next, { playlist, unplayedOnly: fromFallback, nowMs })';
    assert.ok(transitions.includes(check));
  });

  // A manual playlist [A, W, V] with Priority Play; A plays.
  const awv = ['A', 'W', 'V', 'Z', 'Q'].map((id) => makeEpisode({ id, podcastId: 'show' }));
  const manual = makeManualPlaylist(['A', 'W', 'V']);
  const addToEnd = (id: string): QueueEditAction => ({ kind: 'add_to_end', episodeId: id });
  /** Add the external Z to the end, move W and V to the end, then tap W in Up Next. */
  const codexCase = () => {
    let queue = ['A', 'W', 'V'];
    let edits = EMPTY_QUEUE_EDITS;
    for (const id of ['Z', 'W', 'V']) {
      const edited = applyQueueEdit(queue, 'A', edits, addToEnd(id));
      queue = edited.queue;
      edits = edited.edits;
    }
    assert.deepEqual(queue, ['A', 'Z', 'W', 'V']);
    return { queue, edits: consumePinnedEpisode(edits, 'W') };
  };
  const ended = (played: string[]) =>
    awv.map((ep) => (played.includes(ep.id) ? { ...ep, isPlayed: true } : ep));

  it('brings back a passed external Add to Queue entry of a manual playlist (I53)', () => {
    const { queue, edits } = codexCase();
    const afterW: NextEpisodeInput = {
      currentEpisodeId: 'W',
      queueIds: queue,
      queueEdits: edits,
      activePlaylist: manual,
      episodes: ended(['W']),
      podcastsById: { show },
      priorityPlay: true,
      allowLoop: false,
      nowMs: NOW,
    };
    const pickW = resolveNextEpisode(afterW);
    assert.deepEqual([pickW.nextId, pickW.queueIds], ['V', ['A', 'W', 'V', 'Z']]);
    // V ends: Z plays, also once the listener added Z to the playlist meanwhile.
    const afterV = {
      ...afterW,
      currentEpisodeId: 'V',
      queueIds: pickW.queueIds,
      queueEdits: consumePinnedEpisode(edits, 'V'),
      episodes: ended(['W', 'V']),
    };
    assert.equal(resolveNextEpisode(afterV).nextId, 'Z');
    const withZ = { ...afterV, activePlaylist: makeManualPlaylist(['A', 'W', 'V', 'Z']) };
    assert.equal(resolveNextEpisode(withZ).nextId, 'Z');
  });

  it('still drops an external entry with no placement from the history (I53)', () => {
    const input: NextEpisodeInput = {
      currentEpisodeId: 'W',
      queueIds: ['A', 'Q', 'W', 'V'],
      queueEdits: EMPTY_QUEUE_EDITS,
      activePlaylist: manual,
      episodes: ended(['W']),
      podcastsById: { show },
      priorityPlay: true,
      allowLoop: false,
      nowMs: NOW,
    };
    const pick = resolveNextEpisode(input);
    assert.deepEqual([pick.nextId, pick.queueIds], ['V', ['A', 'W', 'V']]);
  });
});

describe('a played entry plays only while it matches the whole smart list (round 22 I54)', () => {
  const show = makePodcast({ id: 'show' });
  const starred = createBuiltInPlaylists().find((pl) => pl.id === 'pl_starred')!;
  const smartList = (rules: Partial<Playlist['rules']>): Playlist => ({
    ...starred,
    id: 'pl_custom',
    isBuiltIn: false,
    rules: { ...DEFAULT_SMART_RULES, ...rules },
  });
  // A, B, C newest first; A plays.
  const abc = (overrides: Record<string, Partial<Episode>>) =>
    ['A', 'B', 'C'].map((id, i) =>
      makeEpisode({ id, podcastId: 'show', pubDate: NOW - i * MIN, ...overrides[id] })
    );
  const onList = (playlist: Playlist, episodes: Episode[]): NextEpisodeInput => ({
    currentEpisodeId: 'A',
    queueIds: ['A', 'B', 'C'],
    queueEdits: EMPTY_QUEUE_EDITS,
    activePlaylist: playlist,
    episodes,
    podcastsById: { show },
    priorityPlay: false,
    allowLoop: false,
    nowMs: NOW,
  });
  const stillWanted = (next: Episode, playlist: Playlist) =>
    advanceStillWanted({
      next,
      showSubscribed: true,
      removed: false,
      fromFallback: false,
      listenerActed: false,
      continuousPlay: true,
      sleepTimerExpired: false,
      episodeEndTimerArmed: false,
      placedByListener: false,
      looped: false,
      loopLists: true,
      playlist,
      nowMs: NOW,
    });

  it('passes over a played entry unstarred while A plays (Priority Play, Loop Lists)', () => {
    const episodes = abc({
      A: { isStarred: true },
      B: { isPlayed: true, isStarred: false },
      C: { isStarred: true },
    });
    const input = { ...onList(starred, episodes), priorityPlay: true, loopLists: true };
    // The refresh keeps B as a loop leaver, but it no longer matches Starred.
    assert.ok(resolveNextEpisode(input).queueIds.includes('B'));
    assert.equal(resolveNextEpisode(input).nextId, 'C');
    assert.equal(resolveNextEpisode({ ...input, allowLoop: true }).nextId, 'C');
    assert.equal(stillWanted(episodes[1], starred), false);
    // Still starred, B plays (round 21).
    const kept = episodes.map((ep) => (ep.id === 'B' ? { ...ep, isStarred: true } : ep));
    assert.equal(resolveNextEpisode({ ...input, episodes: kept }).nextId, 'B');
  });

  it('passes over a played entry whose download was deleted on a played + downloaded list', () => {
    const list = smartList({ playStatus: 'played', downloadStatus: 'downloaded' });
    const downloaded = { isPlayed: true, downloadStatus: 'downloaded' as const };
    const episodes = abc({ A: downloaded, B: { isPlayed: true }, C: downloaded });
    assert.equal(resolveNextEpisode(onList(list, episodes)).nextId, 'C');
    assert.equal(stillWanted(episodes[1], list), false);
  });

  it('plays a played, starred entry of an "unplayed OR starred" list', () => {
    const list = smartList({ matchMode: 'any', playStatus: 'unplayed', starred: 'starred' });
    const episodes = abc({ B: { isPlayed: true, isStarred: true }, C: { isPlayed: true } });
    assert.equal(resolveNextEpisode(onList(list, episodes)).nextId, 'B');
    assert.equal(stillWanted(episodes[1], list), true);
    // A played entry without the star matches neither rule: it is passed over.
    assert.equal(stillWanted(episodes[2], list), false);
    const fromB = { ...onList(list, episodes), currentEpisodeId: 'B' };
    assert.equal(resolveNextEpisode(fromB).nextId, null);
  });
});

describe('CarPlay Up Next keeps the queue (round 2 E6, round 9 I33)', () => {
  const playback = { currentEpisodeId: 'B', queueEpisodeIds: ['A', 'B', 'C', 'D'] };
  const upNext = (episodeId: string) =>
    isCarPlayUpNextTap(playback, { episodeId, source: CARPLAY_UP_NEXT_SOURCE });

  it('treats an Up Next row of an upcoming queue entry as an Up Next tap', () => {
    assert.equal(upNext('C'), true);
    assert.equal(upNext('D'), true);
  });

  it('starts fresh for an episode before the current one or outside the queue', () => {
    assert.equal(upNext('A'), false);
    assert.equal(upNext('B'), false);
    assert.equal(upNext('Z'), false);
  });

  it('starts fresh for a show, Unplayed or Downloads row of a queued episode (I33)', () => {
    assert.equal(isCarPlayUpNextTap(playback, { episodeId: 'C' }), false);
    assert.equal(isCarPlayUpNextTap(playback, { episodeId: 'C', source: 'show' }), false);
  });
});

describe('Add to End on an episode already in the queue (round 1 D5)', () => {
  const addToEnd = (episodeId: string): QueueEditAction => ({ kind: 'add_to_end', episodeId });

  it('moves an episode played past (before the current one) to the end', () => {
    assert.deepEqual(applyQueueEditAction(['A', 'B', 'C', 'D'], 'C', addToEnd('A')), [
      'B',
      'C',
      'D',
      'A',
    ]);
  });

  it('moves an upcoming episode to the end too, and keeps the current one (round 12)', () => {
    const queue = ['A', 'B', 'C', 'D'];
    assert.deepEqual(applyQueueEditAction(queue, 'B', addToEnd('C')), ['A', 'B', 'D', 'C']);
    assert.deepEqual(applyQueueEditAction(queue, 'B', addToEnd('B')), queue);
    assert.deepEqual(applyQueueEditAction(queue, null, addToEnd('A')), ['B', 'C', 'D', 'A']);
  });
});

describe('show queue and the back catalogue (round 1 D8)', () => {
  const DAY = 24 * 60 * MIN;
  const subscribedAt = NOW - 30 * DAY;
  const podcast = makePodcast({ id: 'pod_1', subscribedAt });
  const at = (days: number) => subscribedAt + days * DAY;
  // The show's own order, newest first.
  const sorted = [
    makeEpisode({ id: 'new', pubDate: at(10) }),
    makeEpisode({ id: 'newPlayed', pubDate: at(5), isPlayed: true }),
    makeEpisode({ id: 'atSub', pubDate: at(-1) }),
    makeEpisode({ id: 'old1', pubDate: at(-10) }),
    makeEpisode({ id: 'oldTouched', pubDate: at(-20), positionMs: 5 * MIN }),
    makeEpisode({ id: 'oldPlayed', pubDate: at(-30), isPlayed: true }),
    makeEpisode({ id: 'old2', pubDate: at(-40) }),
  ];
  const backlog = buildBacklogIndex([podcast], sorted);

  it('starting a new episode leaves the untouched back catalogue out', () => {
    assert.deepEqual(buildShowQueueIds(sorted, 'new', backlog), ['new', 'atSub', 'oldTouched']);
  });

  it('starting inside the back catalogue keeps it, so a binge from episode 1 works', () => {
    assert.deepEqual(buildShowQueueIds(sorted, 'old2', backlog), [
      'new',
      'atSub',
      'old1',
      'oldTouched',
      'old2',
    ]);
  });

  it('resuming a back-catalogue episode mid-way is still a binge', () => {
    assert.deepEqual(buildShowQueueIds(sorted, 'oldTouched', backlog), [
      'new',
      'atSub',
      'old1',
      'oldTouched',
      'old2',
    ]);
  });

  it('always includes the started episode, never other played ones, in the given order', () => {
    assert.deepEqual(buildShowQueueIds(sorted, 'newPlayed', backlog), [
      'new',
      'newPlayed',
      'atSub',
      'oldTouched',
    ]);
  });
});

describe('queue edits across restarts and swipe Delete (E45, UI-13, E57)', () => {
  it('restores saved edits, dropping malformed data and episodes no longer in the library', () => {
    const known = new Set(['A', 'X', 'C']);
    // Saved before Add to Queue had its own list: no appendedIds, and it still loads (H5).
    assert.deepEqual(
      sanitizeQueueEdits({ pinnedIds: ['X', 'gone', 7, 'X'], removedIds: ['C', 'gone', 'X'] }, known),
      { pinnedIds: ['X'], appendedIds: [], removedIds: ['C'] }
    );
    assert.deepEqual(sanitizeQueueEdits('junk', known), EMPTY_QUEUE_EDITS);
    assert.deepEqual(sanitizeQueueEdits(null, known), EMPTY_QUEUE_EDITS);
  });

  it('bounds the saved edits, keeping the newest', () => {
    const ids = Array.from({ length: MAX_PERSISTED_QUEUE_EDITS + 5 }, (_, i) => `ep_${i}`);
    const compact = compactQueueEdits({ pinnedIds: [], appendedIds: [], removedIds: ids });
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

  it('checks a shared time on a feed with no duration once the real one loads', () => {
    const undated = { isPlayed: false, positionMs: 90_000, durationMs: 0 };
    const linkAt = 86_399_000;
    const start = resolveStartPositionMs({ episode: undated, explicitStartMs: linkAt, skipIntroSeconds: 0 });
    const check = startCheckFor({ start, explicitStartMs: linkAt, episode: undated });
    assert.ok(check, 'a time with no known end is checked');
    assert.equal(correctLoadedStart(check!, 30 * MIN), 90_000, 'past the end: the saved place');
    assert.equal(correctLoadedStart(check!, 0), null, 'still no duration: nothing to say');
    const inside = startCheckFor({
      start: { startMs: 600_000, skipIntroApplied: false },
      explicitStartMs: 600_000,
      episode: undated,
    });
    assert.equal(correctLoadedStart(inside!, 30 * MIN), null, 'a time inside the episode stays');
    const savedPastEnd = startCheckFor({ start, explicitStartMs: linkAt, episode: { ...undated, positionMs: 40 * MIN } });
    assert.equal(correctLoadedStart(savedPastEnd!, 30 * MIN), 0);
    const known = { ...undated, durationMs: 30 * MIN };
    const knownCheck = startCheckFor({
      start: { startMs: 600_000, skipIntroApplied: false },
      explicitStartMs: 600_000,
      episode: known,
    });
    assert.equal(correctLoadedStart(knownCheck!, 30 * MIN), null, 'a time inside the measured end stays');
    const intro = resolveStartPositionMs({ episode: { ...undated, positionMs: 0 }, skipIntroSeconds: 30 });
    const introCheck = startCheckFor({ start: intro, episode: undated });
    assert.equal(correctLoadedStart(introCheck!, 20_000), 0, 'Skip Intro keeps its own rule');
    assert.equal(correctLoadedStart(introCheck!, 10 * MIN), null);
  });

  it('checks a shared time against the measured end when the feed overstates it (final check F19)', () => {
    // The feed says 60 min; this listener's assembled stream lasts 55 min; the link is at 56:40.
    const feedSays = { isPlayed: false, positionMs: 90_000, durationMs: 60 * MIN };
    const linkAt = 3_400_000;
    const start = resolveStartPositionMs({ episode: feedSays, explicitStartMs: linkAt, skipIntroSeconds: 0 });
    const check = startCheckFor({ start, explicitStartMs: linkAt, episode: feedSays });
    assert.ok(check, 'a feed estimate does not settle the start');
    assert.equal(correctLoadedStart(check!, 55 * MIN), 90_000, 'past the measured end: the saved place');
    assert.equal(correctLoadedStart(check!, 60 * MIN), null, 'inside the measured end: the shared time');
    assert.equal(
      startCheckFor({ start: resolveStartPositionMs({ episode: feedSays, skipIntroSeconds: 0 }), episode: feedSays }),
      null,
      'a resume (no explicit time) is not checked'
    );
  });

  it('keeps the queue when a note or link plays an episode that is already in it', () => {
    const live = { currentEpisodeId: 'a', queueEpisodeIds: ['a', 'b', 'c'], activePlaylistId: 'pl' };
    const kept = { playlistId: 'pl', queueIds: ['a', 'b', 'c'], keepQueueEdits: true };
    assert.deepEqual(keptQueueFor(live, 'b'), kept);
    assert.deepEqual(keptQueueFor(live, 'a'), kept);
    assert.deepEqual(keptQueueFor(live, 'z'), {}, 'an episode outside the queue starts its show queue');
    assert.deepEqual(keptQueueFor({ ...live, currentEpisodeId: 'z' }, 'z'), {
      playlistId: 'pl',
      queueIds: ['a', 'b', 'c'],
      keepQueueEdits: true,
    });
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

  it('Mark Unplayed keeps only a live point below the configured threshold', () => {
    const live = { positionMs: 90_000, durationMs: 120_000 };
    assert.deepEqual(keepOnUnmark(live, 80_000, 95), live);
    assert.equal(keepOnUnmark(live, 150_000, 75), undefined);
    assert.equal(keepOnUnmark(undefined, 100_000, 95), undefined);
    assert.equal(keepOnUnmark({ ...live, durationMs: 0 }, 100_000, 90), undefined);
    assert.deepEqual(keepOnUnmark({ ...live, durationMs: 0 }, 0, 95), { ...live, durationMs: 0 });
    const short = { positionMs: 15_000, durationMs: 15_000 };
    assert.equal(keepOnUnmark(short, 0, 95), undefined);
    assert.equal(keepOnUnmark({ ...short, positionMs: 20_000 }, 0, 95), undefined);
    assert.equal(keepOnUnmark(live, 0, 95, { endHeld: true }), undefined);
    assert.equal(keepOnUnmark(live, 0, 95, { skipOutroSeconds: 30 }), undefined);
    assert.equal(keepOnUnmark({ ...live, positionMs: 110_000 }, 0, 100), undefined);
    const edge = { positionMs: 3_059_600, durationMs: 3_600_000 };
    assert.deepEqual(keepOnUnmark(edge, 0, 95), edge);
    assert.equal(keepOnUnmark(edge, 0, 95, { gpodder: true }), undefined);
  });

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
      'C',
      'D',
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
    assert.deepEqual(replayQueueEdits(['B', 'C'], 'B', actions).edits, {
      pinnedIds: ['P'],
      appendedIds: [],
      removedIds: ['R'],
    });
    assert.deepEqual(replayQueueEdits(['B'], 'B', []).edits, EMPTY_QUEUE_EDITS);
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

    // Preview accounts for effective boost ratio at >1.0x base speed and reports when capped at 1.95x/2.0x
    const gentleAt15 = buildSmartSpeedPreviewTimeline('gentle', 1.5);
    const gentleAt20 = buildSmartSpeedPreviewTimeline('gentle', 2.0);
    assert.ok(gentleAt15.savedVsOffMs > 0 && gentleAt15.savedVsOffMs < gentle.savedVsOffMs);
    assert.equal(gentleAt20.savedVsOffMs, 0);
    assert.equal(smartSpeedCappedNotice(1.5, 'gentle'), null);
    assert.match(smartSpeedCappedNotice(1.95, 'gentle') ?? '', /headroom.*2x.*1\.95x/i);
    assert.match(smartSpeedCappedNotice(2.0, 'gentle') ?? '', /can't boost pauses at 2x.*2x/i);
    // Unknown/prototype level keys normalize cleanly to gentle instead of throwing.
    assert.equal(trimmedPauseDurationMs(1900, 'constructor' as SmartSpeedPreviewMode), trimmedPauseDurationMs(1900, 'gentle'));
    assert.match(smartSpeedCappedNotice(2.0, '__proto__' as 'gentle') ?? '', /2x/);
    assert.ok(previewCacheKey('gentle', 1.5).includes('-r150'));
    assert.equal(expectedPreviewWavBytes('gentle', 2.0), expectedPreviewWavBytes('off', 2.0));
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

describe('consumeAppSeekForStatus (vc7 review fix)', () => {
  it('consumes an in-app seek once its status lands so a later lock-screen seek to the same spot releases heldEnd', () => {
    const t0 = 1_000_000;
    const marker = { gen: 2, positionMs: 600_000, atMs: t0 };

    // Pre-landing status keeps the marker active while exempting nothing yet.
    const pending = consumeAppSeekForStatus(marker, { generation: 2, positionMs: 120_000 }, t0 + 300, null);
    assert.equal(pending.appSeekMs, 600_000);
    assert.deepEqual(pending.next, marker);

    // Status landing at 10:00 exempts the app seek AND consumes the marker.
    const landed = consumeAppSeekForStatus(pending.next, { generation: 2, positionMs: 600_200 }, t0 + 600, null);
    assert.equal(landed.appSeekMs, 600_000);
    assert.equal(landed.next, null);

    // Much later, episode ends and heldEnd is set; lock-screen scrub back to 10:00 MUST release heldEnd.
    const later = consumeAppSeekForStatus(landed.next, { generation: 2, positionMs: 600_000 }, t0 + 3_000_000, null);
    assert.equal(later.appSeekMs, null);
    const held = { episodeId: 'arch-1', endMs: 3_600_000 };
    const afterRewind = heldEndAfterStatus(
      held,
      { episodeId: 'arch-1', positionMs: 600_000, durationMs: 3_600_000 },
      { positionMs: 3_600_000, atMs: t0 + 2_999_000 },
      t0 + 3_000_000,
      later.appSeekMs
    );
    assert.equal(afterRewind, null);
  });

  it('drops an unlanded app seek on generation mismatch and when another seek takes the player elsewhere', () => {
    const t0 = 1_000_000;
    const marker = { gen: 2, positionMs: 600_000, atMs: t0 };

    const wrongGen = consumeAppSeekForStatus(marker, { generation: 3, positionMs: 600_000 }, t0 + 200, null);
    assert.deepEqual(wrongGen, { appSeekMs: null, next: null });

    // Before it lands, a lock-screen scrub takes the player from 2:00 to 30:00: this seek will not land.
    const last = { positionMs: 120_000, atMs: t0 };
    const superseded = consumeAppSeekForStatus(marker, { generation: 2, positionMs: 1_800_000 }, t0 + 500, last);
    assert.deepEqual(superseded, { appSeekMs: null, next: null });
    // Plain playback before it lands keeps it.
    const playing = consumeAppSeekForStatus(marker, { generation: 2, positionMs: 120_500 }, t0 + 500, last);
    assert.deepEqual(playing, { appSeekMs: 600_000, next: marker });
  });
});

describe('a slow app seek keeps its exemption (1.0.2 review: Astra F9, GLM F1)', () => {
  const HOUR = 3_600_000;
  const held = { episodeId: 'arch-1', endMs: HOUR };
  const statusAt = (positionMs: number) => ({ episodeId: 'arch-1', positionMs, durationMs: HOUR });

  it('keeps a played stream\'s held end when an automatic rewind lands 11 s later', () => {
    const t0 = 1_000_000;
    // Marked played at 10:00 and paused; the resume rewinds 10 s, and the weak stream takes 11 s to land.
    const marker = { gen: 2, positionMs: 590_000, atMs: t0 };
    const last = { positionMs: 600_000, atMs: t0 };
    const landedAt = t0 + 11_000;
    const check = consumeAppSeekForStatus(marker, { generation: 2, positionMs: 590_000 }, landedAt, last);
    assert.equal(check.appSeekMs, 590_000);
    assert.equal(check.next, null);
    assert.equal(heldEndAfterStatus(held, statusAt(590_000), last, landedAt, check.appSeekMs), held);
  });

  it('drops an app seek that has not landed within APP_SEEK_LANDING_LIMIT_MS (round 2: Carbon F8, GLM F3)', () => {
    const t0 = 1_000_000;
    const marker = { gen: 2, positionMs: 590_000, atMs: t0 };
    // Its native seek failed quietly: the player played on from 10:00, and now the listener seeks there.
    const deadline = t0 + APP_SEEK_LANDING_LIMIT_MS;
    const last = { positionMs: 660_000, atMs: deadline };
    const inTime = consumeAppSeekForStatus(marker, { generation: 2, positionMs: 590_000 }, deadline, last);
    assert.equal(inTime.appSeekMs, 590_000);
    const late = consumeAppSeekForStatus(marker, { generation: 2, positionMs: 590_000 }, deadline + 1, last);
    assert.deepEqual(late, { appSeekMs: null, next: null });
    assert.equal(heldEndAfterStatus(held, statusAt(590_000), last, deadline + 1, late.appSeekMs), null);
  });
});

describe('a link or note time on the current episode follows the measured end (round 4: Astra F7, Carbon F2)', () => {
  // The feed says 60 min; this listener's stream lasts 55 min; the link is at 56:40.
  const MEASURED_MS = 3_300_000;
  const LINK_AT_MS = 3_400_000;

  it('seeks in place only to a time the player has measured to be inside the stream', () => {
    const tap = { inPlace: true, measuredDurationMs: MEASURED_MS };
    assert.equal(currentEpisodeTap({ ...tap, startMs: 600_000 }), 'seek');
    assert.equal(currentEpisodeTap({ ...tap, startMs: LINK_AT_MS }), 'resume', 'past the end: plays on where it is');
    assert.equal(currentEpisodeTap({ ...tap, startMs: MEASURED_MS }), 'resume', 'the end itself would finish it');
    assert.equal(currentEpisodeTap({ ...tap, startMs: undefined }), 'resume');
  });

  it('loads through the checked start while the player has not measured the stream yet', () => {
    const loading = { inPlace: true, measuredDurationMs: 0 };
    assert.equal(currentEpisodeTap({ ...loading, startMs: LINK_AT_MS }), 'load');
    assert.equal(currentEpisodeTap({ ...loading, startMs: 600_000 }), 'load');
    assert.equal(currentEpisodeTap({ ...loading, startMs: undefined }), 'resume', 'no time: nothing to check');
  });

  it('loads an episode the player does not hold as is', () => {
    assert.equal(currentEpisodeTap({ inPlace: false, measuredDurationMs: MEASURED_MS, startMs: 600_000 }), 'load');
    assert.equal(currentEpisodeTap({ inPlace: false, measuredDurationMs: 0, startMs: undefined }), 'load');
  });
});

describe('Smart Speed asks for Android audio access only from its switch', () => {
  const root = path.resolve(__dirname, '../../..');
  const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
  const sourceFiles = (dir: string): string[] =>
    fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
      const rel = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sourceFiles(rel);
      return /\.tsx?$/.test(entry.name) ? [rel] : [];
    });

  interface FakeSwitchOptions {
    platform?: string;
    access?: boolean;
    continues?: boolean;
    result?: AudioAccessResult;
    /** Holds each save until the test lets it finish. */
    holdSaves?: boolean;
  }

  /** One fake app: a shared setting, a step log, and saves the test can hold. */
  function fakeApp(options: FakeSwitchOptions = {}) {
    const log: string[] = [];
    const held: (() => void)[] = [];
    const app = { setting: true, log, held };
    const steps = (): SmartSpeedSwitchSteps => ({
      platform: options.platform ?? 'android',
      save: async (enabled) => {
        log.push(`save:${enabled}`);
        if (options.holdSaves) await new Promise<void>((done) => held.push(done));
        app.setting = enabled;
      },
      settingIsOn: () => app.setting,
      checkAccess: async () => {
        log.push('check');
        return options.access ?? false;
      },
      explain: async () => {
        log.push('explain');
        return options.continues ?? true;
      },
      request: async () => {
        log.push('request');
        return options.result ?? 'granted';
      },
      offerSettings: async () => {
        log.push('settings');
      },
      cancelStranded: () => false,
    });
    return { app, steps };
  }

  /** Runs the switch flow with fakes and records each step it took. */
  async function runSwitch(next: boolean, options: FakeSwitchOptions = {}) {
    const { app, steps } = fakeApp(options);
    const on = await changeSmartSpeed(next, steps());
    return { on, steps: app.log };
  }

  const flush = () => new Promise((resolve) => setImmediate(resolve));

  it('the switch shows on only when the setting is on and Android allows access; iOS ignores access', () => {
    for (const audioAccess of [true, false, null]) {
      assert.equal(smartSpeedActive({ setting: true, platform: 'ios', audioAccess }), true);
      assert.equal(smartSpeedActive({ setting: false, platform: 'ios', audioAccess }), false);
    }
    assert.equal(smartSpeedActive({ setting: true, platform: 'android', audioAccess: true }), true);
    assert.equal(smartSpeedActive({ setting: true, platform: 'android', audioAccess: false }), false);
    assert.equal(smartSpeedActive({ setting: true, platform: 'android', audioAccess: null }), false);
    assert.equal(smartSpeedActive({ setting: false, platform: 'android', audioAccess: true }), false);
  });

  it('turning on with access already allowed saves and asks nothing', async () => {
    assert.deepEqual(await runSwitch(true, { access: true }), {
      on: true,
      steps: ['save:true', 'check'],
    });
  });

  it('turning on without access explains first; Not Now asks nothing', async () => {
    assert.deepEqual(await runSwitch(true, { continues: false }), {
      on: false,
      steps: ['save:true', 'check', 'explain'],
    });
  });

  it('Continue asks Android; granted turns Smart Speed on, denied leaves it off', async () => {
    assert.deepEqual(await runSwitch(true, { result: 'granted' }), {
      on: true,
      steps: ['save:true', 'check', 'explain', 'request'],
    });
    assert.deepEqual(await runSwitch(true, { result: 'denied' }), {
      on: false,
      steps: ['save:true', 'check', 'explain', 'request'],
    });
  });

  it('a blocked request offers Settings', async () => {
    assert.deepEqual(await runSwitch(true, { result: 'blocked' }), {
      on: false,
      steps: ['save:true', 'check', 'explain', 'request', 'settings'],
    });
  });

  it('turning off, and iOS, only save', async () => {
    assert.deepEqual(await runSwitch(false), { on: false, steps: ['save:false'] });
    assert.deepEqual(await runSwitch(true, { platform: 'ios' }), {
      on: true,
      steps: ['save:true'],
    });
  });

  it('a failed save stops the flow before any question', async () => {
    const { app, steps } = fakeApp();
    await assert.rejects(
      changeSmartSpeed(true, {
        ...steps(),
        save: async () => {
          throw new Error('disk full');
        },
      })
    );
    assert.deepEqual(app.log, []);
  });

  it('round 1 item 3: a double tap shows one explanation; the older tap ends without a word', async () => {
    const { app, steps } = fakeApp({ holdSaves: true });
    const first = changeSmartSpeed(true, steps());
    const second = changeSmartSpeed(true, steps());
    await flush();
    app.held.splice(0).forEach((done) => done());
    assert.deepEqual(await Promise.all([first, second]), [null, true]);
    assert.deepEqual(app.log.filter((step) => step === 'explain'), ['explain']);
    assert.deepEqual(app.log.filter((step) => step === 'request'), ['request']);
  });

  it('round 1 item 3: on, then off before the explanation: nothing is asked', async () => {
    const { app, steps } = fakeApp({ holdSaves: true });
    const turnOn = changeSmartSpeed(true, steps());
    const turnOff = changeSmartSpeed(false, steps());
    await flush();
    app.held.splice(0).forEach((done) => done());
    assert.deepEqual(await Promise.all([turnOn, turnOff]), [null, false]);
    assert.deepEqual(app.log, ['save:true', 'save:false']);
  });

  it('round 1 item 3: a tap while a question is up asks nothing more', async () => {
    const { app, steps } = fakeApp();
    let answer: (confirmed: boolean) => void = () => {};
    const slowExplain = {
      ...steps(),
      explain: () => {
        app.log.push('explain');
        return new Promise<boolean>((resolve) => (answer = resolve));
      },
    };
    const first = changeSmartSpeed(true, slowExplain);
    await flush();
    const second = await changeSmartSpeed(true, steps());
    assert.equal(second, null, 'no feedback for the extra tap');
    answer(true);
    assert.equal(await first, true, 'Continue on the shown explanation still asks');
    assert.deepEqual(app.log.filter((step) => step === 'explain'), ['explain']);
  });

  it('round 2 item 1: a tap that finds a stranded question (dialog dropped) cancels it and starts fresh', async () => {
    const { app, steps } = fakeApp();
    let answerOld: (confirmed: boolean) => void = () => {};
    const oldFlow = changeSmartSpeed(true, {
      ...steps(),
      explain: () => {
        app.log.push('explain:old');
        return new Promise<boolean>((resolve) => (answerOld = resolve));
      },
    });
    await flush();
    let answerNew: (confirmed: boolean) => void = () => {};
    const newFlow = changeSmartSpeed(true, {
      ...steps(),
      cancelStranded: () => {
        answerOld(false); // what cancelStrandedQuestions does to the dropped question
        return true;
      },
      explain: () => {
        app.log.push('explain:new');
        return new Promise<boolean>((resolve) => (answerNew = resolve));
      },
    });
    assert.equal(await oldFlow, false, 'the stranded question ends as Not Now');
    await flush();
    assert.equal(await changeSmartSpeed(true, steps()), null, 'the fresh flow still owns the asking');
    answerNew(true);
    assert.equal(await newFlow, true);
    assert.deepEqual(app.log.filter((step) => step.startsWith('explain')), [
      'explain:old',
      'explain:new',
    ]);
  });

  it('final check item 2: a tap supersedes a flow whose system request Android lost', async () => {
    const { app, steps } = fakeApp();
    const lostFlow = changeSmartSpeed(true, {
      ...steps(),
      request: () => {
        app.log.push('request:lost');
        return new Promise<AudioAccessResult>(() => {}); // never answers
      },
    });
    await flush();
    let dropped = false;
    const fresh = await changeSmartSpeed(true, {
      ...steps(),
      cancelStranded: () => (dropped = true), // the controller dropped the lost request
    });
    assert.equal(dropped, true);
    assert.equal(fresh, true);
    assert.deepEqual(app.log.filter((step) => step.startsWith('request')), [
      'request:lost',
      'request',
    ]);
    void lostFlow;
  });

  it('final check item 3: every tap releases what Android dropped, before any early return', async () => {
    for (const [next, options] of [
      [false, {}],
      [true, { platform: 'ios' }],
      [true, { access: true }],
    ] as [boolean, FakeSwitchOptions][]) {
      const { steps } = fakeApp(options);
      let released = 0;
      await changeSmartSpeed(next, {
        ...steps(),
        cancelStranded: () => {
          released += 1;
          return false;
        },
      });
      assert.equal(released, 1, `${next} ${JSON.stringify(options)}`);
    }
  });

  it('round 1 item 3: a failed save of a superseded tap stays quiet', async () => {
    const { app, steps } = fakeApp({ holdSaves: true });
    const failing = changeSmartSpeed(true, {
      ...steps(),
      save: () => new Promise<void>((_, fail) => app.held.push(() => fail(new Error('disk')))),
    });
    const newer = changeSmartSpeed(false, steps());
    await flush();
    app.held.splice(0).forEach((done) => done());
    assert.deepEqual(await Promise.all([failing, newer]), [null, false]);
  });

  it('round 1 item 8: a restore that turns Smart Speed off stops the flow and reports off', async () => {
    const offBeforeRequest = fakeApp();
    const explainThenRestore = {
      ...offBeforeRequest.steps(),
      explain: async () => {
        offBeforeRequest.app.setting = false; // the restore lands while the explanation is up
        return true;
      },
    };
    assert.equal(await changeSmartSpeed(true, explainThenRestore), false);
    assert.equal(offBeforeRequest.app.log.includes('request'), false);

    const offDuringRequest = fakeApp({ result: 'granted' });
    const requestThenRestore = {
      ...offDuringRequest.steps(),
      request: async (): Promise<AudioAccessResult> => {
        offDuringRequest.app.setting = false;
        return 'granted';
      },
    };
    assert.equal(await changeSmartSpeed(true, requestThenRestore), false, 'no success reported');

    const offWithAccess = fakeApp({ access: true });
    const checkThenRestore = {
      ...offWithAccess.steps(),
      checkAccess: async () => {
        offWithAccess.app.setting = false;
        return true;
      },
    };
    assert.equal(await changeSmartSpeed(true, checkThenRestore), false);
  });

  it('round 1 item 9: iOS on then off quickly: only the latest tap reports', async () => {
    const { app, steps } = fakeApp({ platform: 'ios', holdSaves: true });
    const turnOn = changeSmartSpeed(true, steps());
    const turnOff = changeSmartSpeed(false, steps());
    await flush();
    app.held.splice(0).forEach((done) => done());
    assert.deepEqual(await Promise.all([turnOn, turnOff]), [null, false]);
  });

  it('subscribers hear a change of access, once', () => {
    const start = getSmartSpeedAudioAccess();
    let heard = 0;
    const stop = subscribeSmartSpeedAudioAccess(() => {
      heard += 1;
    });
    noteSmartSpeedAudioAccess(true);
    noteSmartSpeedAudioAccess(true);
    noteSmartSpeedAudioAccess(false);
    stop();
    noteSmartSpeedAudioAccess(true);
    assert.equal(heard, start === true ? 1 : 2);
    assert.equal(getSmartSpeedAudioAccess(), true);
  });

  it('the alerts say exactly what the listener was promised', () => {
    assert.deepEqual(AUDIO_ACCESS_EXPLANATION, {
      title: 'Smart Speed Needs Audio Access',
      message:
        'To find silences, Smart Speed listens to the episode as it plays. Android calls this permission "record audio". Spruce does not record, keep, or send any sound.',
      cancelLabel: 'Not Now',
      confirmLabel: 'Continue',
    });
    assert.deepEqual(AUDIO_ACCESS_SETTINGS, {
      title: 'Allow Audio Access in Settings',
      message:
        'Android has turned off audio access for Spruce. To use Smart Speed, open Settings, then Permissions, then Microphone, and choose Allow.',
      cancelLabel: 'Cancel',
      confirmLabel: 'Open Settings',
    });
  });

  it('Play, settings writes, restore and sync never ask: the store has no request', () => {
    const store = read('src/store/usePineStore.ts');
    assert.doesNotMatch(store, /requestSmartSpeedPermission/);
    assert.doesNotMatch(store, /PermissionsAndroid/);
    // Settings writes still turn the trimmer on; the controller only checks there.
    assert.match(store, /if \(patch\.smartSpeed !== undefined\) \{[^}]*audioController\.setSmartSpeed\(effectiveSmartSpeed\);/);
    // Media-variant switches pass the resolved per-podcast rule, never the raw global setting.
    assert.doesNotMatch(store, /smartSpeed:\s*state\.settings\.smartSpeed/);
    assert.doesNotMatch(store, /smartSpeed:\s*st\.settings\.smartSpeed/);
    assert.doesNotMatch(store, /smartSpeed:\s*liveState\.settings\.smartSpeed/);
  });

  it('only the Smart Speed switch asks, and the controller is the one place that calls Android', () => {
    const callers = sourceFiles('src')
      .filter((file) => /\.requestSmartSpeedPermission\(/.test(read(file)))
      .sort();
    assert.deepEqual(callers, [path.join('src', 'components', 'useSmartSpeedSwitch.ts')]);
    const requesters = sourceFiles('src')
      .filter((file) => /PermissionsAndroid\.request\(/.test(read(file)))
      .sort();
    assert.deepEqual(requesters, [path.join('src', 'engine', 'playback', 'audioController.ts')]);
    // Our explanation replaces React Native's rationale dialog.
    assert.match(
      read('src/engine/playback/audioController.ts'),
      /PermissionsAndroid\.request\(PermissionsAndroid\.PERMISSIONS\.RECORD_AUDIO\);/
    );
  });

  it('both screens show and change Smart Speed through the shared switch', () => {
    for (const file of ['src/app/player.tsx', 'src/app/settings/global.tsx']) {
      const screen = read(file);
      assert.match(screen, /= useSmartSpeedSwitch\([^)]*\);/, file);
      assert.doesNotMatch(screen, /settings\.smartSpeed\b/, `${file} reads the raw setting`);
      assert.doesNotMatch(screen, /\{ smartSpeed: /, `${file} writes the raw setting`);
    }
    const podcastSettings = read('src/app/podcast/[id]/settings.tsx');
    assert.match(podcastSettings, /usePodcastSmartSpeedOverride\(podcastId\)/);
    assert.doesNotMatch(podcastSettings, /\{ smartSpeed: /, 'podcast settings writes via override hook');
  });

  it('round 1 item 2: each switch checks again when it mounts, and so does voice search', () => {
    const player = read('src/app/player.tsx');
    assert.equal(
      (player.match(/= useSmartSpeedSwitch\([^)]*\);/g) ?? []).length,
      2,
      'the player (its button) and the speed sheet each hold the switch'
    );
    assert.match(
      read('src/components/useSmartSpeedSwitch.ts'),
      /useEffect\(\(\) => \{\s*audioController\.refreshAudioAccess\(\);\s*\}, \[\]\);/
    );
    assert.match(
      read('src/components/VoiceSearchButton.tsx'),
      /await startVoiceRecognition\(\);[\s\S]{0,160}audioController\.refreshAudioAccess\(\);/
    );
  });

  it('round 1 items 4, 5: both questions go through askWhileOnScreen, cancelable, Back = cancel', () => {
    const hook = read('src/components/useSmartSpeedSwitch.ts');
    assert.match(hook, /explain: \(\) => askWhileOnScreen\(AUDIO_ACCESS_EXPLANATION, screenHost\)/);
    assert.match(hook, /askWhileOnScreen\(AUDIO_ACCESS_SETTINGS, screenHost\)/);
    assert.match(hook, /\{ cancelable: true, onDismiss: \(\) => answer\(false\) \}/);
    assert.match(hook, /isOnScreen: \(\) => AppState\.currentState === 'active'/);
    assert.match(hook, /cancelStranded,\n/);
    assert.doesNotMatch(hook, /confirmAction/);
  });

  it('final check items 2, 3: a tap cancels stranded questions and requests; access or off releases questions', () => {
    const hook = read('src/components/useSmartSpeedSwitch.ts');
    assert.match(
      hook,
      /const question = cancelStrandedQuestions\(\);\s*const request = audioController\.dropStrandedPermissionRequest\(\);\s*return question \|\| request;/
    );
    assert.match(
      hook,
      /if \(!setting \|\| audioAccess === true\) cancelStrandedQuestions\(\);\s*\}, \[setting, audioAccess\]\);/
    );
  });

  it('round 2 item 2: on Android, window focus (split screen) checks access again', () => {
    assert.match(
      read('src/app/_layout.tsx'),
      /Platform\.OS !== 'android'\) return;\s*const focusSub = AppState\.addEventListener\('focus', \(\) => \{\s*audioController\.refreshAudioAccessIfUsed\(\);/
    );
  });
});

describe('askWhileOnScreen: a question that always settles (round 1 items 4, 5)', () => {
  const copy: QuestionCopy = { title: 'T', message: 'M', cancelLabel: 'No', confirmLabel: 'Yes' };

  function fakeHost(onScreen = true) {
    const state = {
      shown: 0,
      released: 0,
      watching: 0,
      answer: (_confirmed: boolean) => {},
      leave: () => {},
    };
    const host: QuestionHost = {
      isOnScreen: () => onScreen,
      onLeaveScreen: (leave) => {
        state.watching += 1;
        state.leave = leave;
        return () => {
          state.watching -= 1;
        };
      },
      show: (_copy, answer) => {
        state.shown += 1;
        state.answer = answer;
        return () => {
          state.released += 1;
        };
      },
    };
    return { host, state };
  }

  it('off screen: nothing shows, and it settles as cancelled', async () => {
    const { host, state } = fakeHost(false);
    assert.equal(await askWhileOnScreen(copy, host), false);
    assert.equal(state.shown, 0);
    assert.equal(state.watching, 0);
  });

  it('the confirm button settles true and takes the cover down', async () => {
    const { host, state } = fakeHost();
    const asked = askWhileOnScreen(copy, host);
    state.answer(true);
    assert.equal(await asked, true);
    assert.equal(state.released, 1);
    assert.equal(state.watching, 0);
  });

  it('Back or an outside tap (a dismiss) settles false', async () => {
    const { host, state } = fakeHost();
    const asked = askWhileOnScreen(copy, host);
    state.answer(false);
    assert.equal(await asked, false);
  });

  it('round 2 item 1: leaving the screen does not settle; Continue after the return still answers', async () => {
    const { host, state } = fakeHost();
    const asked = askWhileOnScreen(copy, host);
    state.leave(); // Home: Android keeps the dialog
    assert.equal(state.released, 0, 'the dialog still covers the player');
    state.answer(true);
    assert.equal(await asked, true);
    assert.equal(state.released, 1);
    assert.equal(state.watching, 0);
  });

  it('round 2 item 1: cancelStrandedQuestions cancels only questions open across a background trip', async () => {
    const crossed = fakeHost();
    const stayed = fakeHost();
    const strandedAsk = askWhileOnScreen(copy, crossed.host);
    const liveAsk = askWhileOnScreen(copy, stayed.host);
    crossed.state.leave();
    assert.equal(cancelStrandedQuestions(), true);
    assert.equal(await strandedAsk, false);
    assert.equal(crossed.state.released, 1, 'its cover comes down');
    assert.equal(cancelStrandedQuestions(), false, 'nothing else stranded');
    stayed.state.answer(true);
    assert.equal(await liveAsk, true);
  });

  it('an answer during show still takes everything down once', async () => {
    const { host, state } = fakeHost();
    const eager: QuestionHost = {
      ...host,
      show: (shownCopy, answer) => {
        const release = host.show(shownCopy, answer);
        answer(false);
        return release;
      },
    };
    assert.equal(await askWhileOnScreen(copy, eager), false);
    assert.equal(state.released, 1);
    assert.equal(state.watching, 0);
  });
});

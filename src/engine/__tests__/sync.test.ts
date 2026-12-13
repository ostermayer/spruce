import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as vm from 'node:vm';
import ts from 'typescript';

import {
  DEFAULT_GLOBAL_SETTINGS,
  DEFAULT_PODCAST_SETTINGS,
  Episode,
  Playlist,
  Podcast,
  SyncEpisodeAction,
} from '../../models/types';
import {
  applyRemoteActions,
  buildPlayedStateActions,
  createSingleFlight,
  GPodderRemoteEpisodeAction,
  parseGPodderTimestamp,
  parsePineBackup,
  performGPodderSync,
  planRemoteAdds,
  pruneAcknowledgedActions,
  selectLatestStateActions,
  serializePineBackup,
  summarizePineBackup,
  toGPodderPayload,
} from '../sync/gpodderSync';
import {
  bindGPodderSecret,
  resolveGPodderCredential,
  unlockGPodderSecret,
} from '../sync/gpodderCredentials';
import {
  buildLocalPearSnapshot,
  mergeBookmarks,
  mergePearSnapshots,
  PearSyncSnapshot,
} from '../sync/pearSyncModel';
import {
  applyPearEpisodeStates,
  isMergeWinnerApplicable,
  shouldReseekLoadedPlayer,
} from '../sync/pearApply';
import {
  planUnsubscribe,
  pruneDownloadMaps,
  reorderPlaylistsByIds,
  withLivePlaybackPosition,
  withUnsubscribeTombstone,
} from '../sync/libraryState';
import {
  movePendingStatesToFeed,
  partitionEpisodeStates,
  pendingFromGPodderActions,
  pendingFromRestoreStates,
  prunePendingStates,
  resolvePendingStates,
  MAX_PENDING_GPODDER_ROWS,
  feedUrlsOfRestoredShows,
  skippedShowStatesTarget,
  statesOfSkippedShows,
} from '../sync/pendingEpisodeStates';
import { normalizeFeedUrl, stableId } from '../utils/formatters';
import {
  buildCloudBackupSnapshot,
  CLOUD_BACKUP_READ_ORDER,
  pickFirstValidSnapshot,
  serializeCloudBackupSnapshot,
  shouldAdoptRestoredCreditKey,
} from '../storage/cloudBackupModel';
import {
  deriveFallbackGuid,
  fetchTextWithDeadline,
  parsePodcastFeedXml,
} from '../parser/feedParser';

const FEED = 'https://feeds.example.com/show.xml';
const T0 = 1_800_000_000_000;

function makePodcast(overrides: Partial<Podcast> = {}): Podcast {
  return {
    id: 'pod_1',
    feedUrl: FEED,
    title: 'Show',
    author: '',
    description: '',
    artworkUrl: '',
    categories: [],
    explicit: false,
    lastRefreshedAt: 0,
    subscribedAt: T0,
    updatedAt: 0,
    settings: { ...DEFAULT_PODCAST_SETTINGS },
    ...overrides,
  };
}

function makeEpisode(overrides: Partial<Episode> = {}): Episode {
  return {
    id: 'ep_1',
    podcastId: 'pod_1',
    guid: 'g1',
    title: 'Episode',
    description: '',
    pubDate: T0,
    durationMs: 60 * 60_000,
    positionMs: 0,
    mediaUrl: 'https://cdn.example.com/ep1.mp3',
    mediaType: 'audio',
    mimeType: 'audio/mpeg',
    fileSizeBytes: 0,
    isPlayed: false,
    isStarred: false,
    downloadStatus: 'not_downloaded',
    downloadProgress: 0,
    chapters: [],
    bookmarks: [],
    addedAt: T0,
    updatedAt: 0,
    ...overrides,
  };
}

function makePlaylist(overrides: Partial<Playlist> = {}): Playlist {
  return {
    id: 'pl_1',
    name: 'List',
    icon: 'list',
    isSmart: false,
    sortOrder: 'manual',
    continuousPlay: true,
    manualEpisodeIds: [],
    displayOrder: 0,
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

function snapshot(
  deviceId: string,
  params: {
    podcasts?: Podcast[];
    episodes?: Episode[];
    playlists?: Playlist[];
    unsubscribedFeeds?: Record<string, number>;
  }
): PearSyncSnapshot {
  return buildLocalPearSnapshot({
    deviceId,
    podcasts: params.podcasts ?? [],
    episodes: params.episodes ?? [],
    playlists: params.playlists ?? [],
    tombstones: {
      unsubscribedFeeds: params.unsubscribedFeeds ?? {},
      deletedPlaylists: {},
      deletedBookmarks: {},
    },
  });
}

function remoteAction(overrides: Partial<GPodderRemoteEpisodeAction>): GPodderRemoteEpisodeAction {
  return {
    podcast: FEED,
    episode: 'https://cdn.example.com/ep1.mp3',
    guid: 'g1',
    action: 'play',
    timestamp: '2027-01-15T08:00:00',
    position: 600,
    total: 3600,
    ...overrides,
  };
}

const actionCtx = {
  feedUrlByPodcastId: new Map([['pod_1', FEED]]),
  markPlayedThresholdPercent: 95,
  playingEpisodeId: null,
  nowMs: T0,
};

describe('Sync revisions (E01, E14, N1)', () => {
  it('E01: an untouched episode (revision 0) is not in the Pear snapshot', () => {
    const snap = snapshot('dev_b', {
      podcasts: [makePodcast()],
      episodes: [makeEpisode()],
    });
    assert.deepEqual(Object.keys(snap.episodes), []);
  });

  it('E01: a stateful episode sends its own revision, never its insert time', () => {
    const snap = snapshot('dev_b', {
      podcasts: [makePodcast()],
      episodes: [makeEpisode({ isStarred: true, updatedAt: 0 })],
    });
    assert.equal(snap.episodes[`${FEED}::g1`].updatedAt, 0);
  });

  it('E01: a remote played state wins over a local untouched episode', () => {
    const remote = snapshot('dev_a', {
      podcasts: [makePodcast()],
      episodes: [makeEpisode({ isPlayed: true, positionMs: 3_000_000, updatedAt: T0 - 86_400_000 })],
    });
    const local = snapshot('dev_b', {
      podcasts: [makePodcast()],
      episodes: [makeEpisode({ addedAt: T0 + 86_400_000 })],
    });
    const merged = mergePearSnapshots(local, remote);
    const applied = applyPearEpisodeStates([makeEpisode({ addedAt: T0 + 86_400_000 })], {
      feedUrlByPodcastId: new Map([['pod_1', FEED]]),
      statesByKey: new Map(merged.episodeStatesToApply.map((st) => [`${FEED}::${st.guid}`, st])),
      playingEpisodeId: null,
      deletedBookmarks: {},
    });
    assert.equal(applied.changed.length, 1);
    assert.equal(applied.changed[0].isPlayed, true);
    assert.equal(applied.changed[0].positionMs, 3_000_000);
  });

  it('E14: untouched remote show settings do not overwrite a local edit', () => {
    const local = snapshot('dev_a', {
      podcasts: [
        makePodcast({
          subscribedAt: T0,
          updatedAt: T0 + 1000,
          settings: { ...DEFAULT_PODCAST_SETTINGS, playbackSpeed: 1.8 },
        }),
      ],
    });
    const freshDevice = snapshot('dev_b', {
      podcasts: [makePodcast({ subscribedAt: T0 + 50_000, updatedAt: 0 })],
    });
    const merged = mergePearSnapshots(local, freshDevice);
    assert.deepEqual(merged.podcastSettingsToUpdate, []);
    assert.equal(merged.merged.subscriptions[FEED].settings?.playbackSpeed, 1.8);
  });

  it('E14: a fresh subscription still beats an older unsubscribe tombstone', () => {
    const tombstoned = snapshot('dev_a', { unsubscribedFeeds: { [FEED]: T0 + 10 } });
    const resubscribed = snapshot('dev_b', {
      podcasts: [makePodcast({ subscribedAt: T0 + 20, updatedAt: 0 })],
    });
    const onA = mergePearSnapshots(tombstoned, resubscribed);
    assert.deepEqual(onA.feedsToSubscribe.map((f) => f.feedUrl), [FEED]);
    assert.equal(onA.feedsToSubscribe[0].subscribedAt, T0 + 20);
    const onB = mergePearSnapshots(resubscribed, tombstoned);
    assert.deepEqual(onB.feedsToUnsubscribe, []);
  });

  it('E14: a default built-in playlist (revision 0) does not overwrite a local edit', () => {
    const edited = makePlaylist({ id: 'pl_unplayed', isBuiltIn: true, name: 'Mine', updatedAt: T0 });
    const fresh = makePlaylist({ id: 'pl_unplayed', isBuiltIn: true, name: 'Unplayed', updatedAt: 0 });
    const merged = mergePearSnapshots(
      snapshot('dev_a', { playlists: [edited] }),
      snapshot('dev_b', { playlists: [fresh] })
    );
    assert.deepEqual(merged.playlistsToUpsert, []);
    assert.equal(snapshot('dev_b', { playlists: [fresh] }).playlists.pl_unplayed.updatedAt, 0);
  });

  it('N1: a reorder stamps only the playlists that moved', () => {
    const a = makePlaylist({ id: 'a', displayOrder: 0, updatedAt: 1 });
    const b = makePlaylist({ id: 'b', displayOrder: 1, updatedAt: 1 });
    const c = makePlaylist({ id: 'c', displayOrder: 2, updatedAt: 1 });
    const res = reorderPlaylistsByIds([a, b, c], ['a', 'c', 'b'], T0);
    assert.deepEqual(res.playlists.map((p) => p.id), ['a', 'c', 'b']);
    assert.deepEqual(res.changed.map((p) => p.id).sort(), ['b', 'c']);
    assert.equal(res.playlists[0].updatedAt, 1);
  });

  it('N1: playlists missing from the order are kept, not dropped', () => {
    const a = makePlaylist({ id: 'a', displayOrder: 0 });
    const b = makePlaylist({ id: 'b', displayOrder: 1 });
    const res = reorderPlaylistsByIds([a, b], ['b'], T0);
    assert.deepEqual(res.playlists.map((p) => p.id), ['b', 'a']);
  });
});

describe('Pear apply (E03, E04, E05, E11, E13)', () => {
  it('E03: mergeBookmarks keeps a local bookmark missing remotely and drops a tombstoned one', () => {
    const local = [
      { id: 'bm_new', episodeId: 'ep_1', positionMs: 10, note: 'new', createdAt: T0 + 5 },
      { id: 'bm_gone', episodeId: 'ep_1', positionMs: 20, note: 'gone', createdAt: T0 },
    ];
    const merged = mergeBookmarks(local, [], { bm_gone: T0 + 1 });
    assert.deepEqual(merged.map((b) => b.id), ['bm_new']);
  });

  it('E03: applying a merged state keeps a bookmark added while the merge ran', () => {
    const live = makeEpisode({
      updatedAt: T0 + 10,
      bookmarks: [{ id: 'bm_live', episodeId: 'ep_1', positionMs: 5, note: 'x', createdAt: T0 + 9 }],
    });
    const state = {
      podcastFeedUrl: FEED,
      guid: 'g1',
      positionMs: 1000,
      durationMs: 0,
      isPlayed: false,
      isStarred: false,
      bookmarks: [],
      updatedAt: T0,
    };
    const res = applyPearEpisodeStates([live], {
      feedUrlByPodcastId: new Map([['pod_1', FEED]]),
      statesByKey: new Map([[`${FEED}::g1`, state]]),
      playingEpisodeId: null,
      deletedBookmarks: {},
    });
    assert.deepEqual(res.changed[0].bookmarks.map((b) => b.id), ['bm_live']);
  });

  it('E04: a remote unsubscribe keeps the remote deletion time', () => {
    const merged = mergePearSnapshots(
      snapshot('dev_a', { podcasts: [makePodcast({ subscribedAt: T0 })] }),
      snapshot('dev_b', { unsubscribedFeeds: { [FEED]: T0 + 100 } })
    );
    assert.deepEqual(merged.feedsToUnsubscribe, [{ feedUrl: FEED, deletedAt: T0 + 100 }]);
    const tombstones = withUnsubscribeTombstone(
      { unsubscribedFeeds: {}, deletedPlaylists: {}, deletedBookmarks: {} },
      FEED,
      T0 + 100
    );
    assert.equal(tombstones.unsubscribedFeeds[FEED], T0 + 100);
  });

  it('E04: a delayed tombstone stored with its own time loses to a newer subscription', () => {
    const tombstones = withUnsubscribeTombstone(
      { unsubscribedFeeds: {}, deletedPlaylists: {}, deletedBookmarks: {} },
      FEED,
      T0 + 100
    );
    const afterApply = snapshot('dev_a', { unsubscribedFeeds: tombstones.unsubscribedFeeds });
    const thirdDevice = snapshot('dev_c', {
      podcasts: [makePodcast({ subscribedAt: T0 + 200 })],
    });
    const merged = mergePearSnapshots(thirdDevice, afterApply);
    assert.deepEqual(merged.feedsToUnsubscribe, []);
  });

  it('E05: a newer remote settings revision with equal settings is still stored', () => {
    const merged = mergePearSnapshots(
      snapshot('dev_a', { podcasts: [makePodcast({ updatedAt: T0 + 10 })] }),
      snapshot('dev_b', { podcasts: [makePodcast({ updatedAt: T0 + 50 })] })
    );
    assert.equal(merged.podcastSettingsToUpdate.length, 1);
    assert.equal(merged.podcastSettingsToUpdate[0].updatedAt, T0 + 50);
  });

  it('E05: after storing that revision, an older tombstone does not unsubscribe', () => {
    const bumped = snapshot('dev_a', {
      podcasts: [makePodcast({ subscribedAt: T0, updatedAt: T0 + 50 })],
    });
    const merged = mergePearSnapshots(bumped, snapshot('dev_c', { unsubscribedFeeds: { [FEED]: T0 + 30 } }));
    assert.deepEqual(merged.feedsToUnsubscribe, []);
  });

  it('E05: a later remote re-subscribe time is raised locally', () => {
    const merged = mergePearSnapshots(
      snapshot('dev_a', { podcasts: [makePodcast({ subscribedAt: T0 })] }),
      snapshot('dev_b', { podcasts: [makePodcast({ subscribedAt: T0 + 500 })] })
    );
    assert.deepEqual(merged.subscribedAtToRaise, [{ feedUrl: FEED, subscribedAt: T0 + 500 }]);
  });

  it('E11: a synced position re-seeks a loaded, paused player only', () => {
    const prev = makeEpisode({ positionMs: 600_000 });
    const next = makeEpisode({ positionMs: 1_800_000 });
    const paused = { currentEpisodeId: 'ep_1', isPlaying: false, positionMs: 600_000 };
    assert.equal(shouldReseekLoadedPlayer(prev, next, paused), true);
    assert.equal(shouldReseekLoadedPlayer(prev, next, { ...paused, isPlaying: true }), false);
    assert.equal(shouldReseekLoadedPlayer(prev, next, { ...paused, currentEpisodeId: 'other' }), false);
    assert.equal(shouldReseekLoadedPlayer(prev, prev, paused), false);
  });

  it('E13: an unchanged record applies an equal-revision merge winner', () => {
    assert.equal(isMergeWinnerApplicable(T0, T0, T0), true);
    assert.equal(isMergeWinnerApplicable(T0 + 5, T0, T0), false);
    assert.equal(isMergeWinnerApplicable(T0 + 5, T0, T0 + 6), true);
  });

  it('E13: A<-B and B<-A converge on the same playlist with equal revisions', () => {
    const a = makePlaylist({ id: 'tie', name: 'Alpha', updatedAt: T0 });
    const b = makePlaylist({ id: 'tie', name: 'Beta', updatedAt: T0 });
    const ab = mergePearSnapshots(snapshot('a', { playlists: [a] }), snapshot('b', { playlists: [b] }));
    const ba = mergePearSnapshots(snapshot('b', { playlists: [b] }), snapshot('a', { playlists: [a] }));
    const winnerOnA = ab.playlistsToUpsert[0]?.name ?? 'Alpha';
    const winnerOnB = ba.playlistsToUpsert[0]?.name ?? 'Beta';
    assert.equal(winnerOnA, winnerOnB);
    // The side that must change holds an unchanged record, so the store applies the winner.
    assert.equal(isMergeWinnerApplicable(T0, T0, T0), true);
  });
});

describe('Live playback position (E06)', () => {
  it('overlays only the current episode with the live player position', () => {
    const eps = [makeEpisode({ id: 'ep_1', positionMs: 0 }), makeEpisode({ id: 'ep_2', positionMs: 5 })];
    const playing = {
      currentEpisodeId: 'ep_1',
      isPlaying: true,
      positionMs: 1_800_000,
      durationMs: 3_600_000,
    };
    const res = withLivePlaybackPosition(eps, playing, T0);
    assert.equal(res[0].positionMs, 1_800_000);
    assert.equal(res[0].updatedAt, T0);
    assert.equal(res[1], eps[1]);
    // A paused player already committed its position; a stale one must not win.
    assert.equal(withLivePlaybackPosition(eps, { ...playing, isPlaying: false }, T0), eps);
  });

  it('serializePineBackup includes the overlaid first listen', () => {
    const eps = withLivePlaybackPosition(
      [makeEpisode()],
      { currentEpisodeId: 'ep_1', isPlaying: true, positionMs: 1_800_000, durationMs: 0 },
      T0
    );
    const backup = JSON.parse(
      serializePineBackup(DEFAULT_GLOBAL_SETTINGS, [makePodcast()], eps, [])
    );
    assert.equal(backup.episodeStates.length, 1);
    assert.equal(backup.episodeStates[0].positionMs, 1_800_000);
  });
});

describe('gPodder apply and payload (E07-E10, E12, E15, E21, E23)', () => {
  it('E08: zone-less gPodder timestamps are UTC', () => {
    assert.equal(parseGPodderTimestamp('2026-12-04T10:00:00'), Date.UTC(2026, 11, 4, 10));
    assert.equal(parseGPodderTimestamp('2026-12-04T10:00:00+02:00'), Date.UTC(2026, 11, 4, 8));
    assert.equal(parseGPodderTimestamp('2026-12-04T10:00:00Z'), Date.UTC(2026, 11, 4, 10));
    assert.equal(parseGPodderTimestamp(''), 0);
  });

  it('E08: parsing does not depend on the device time zone', () => {
    const modulePath = path.join(__dirname, '..', 'sync', 'gpodderSync.js');
    const out = execFileSync(
      process.execPath,
      ['-e', `console.log(require(${JSON.stringify(modulePath)}).parseGPodderTimestamp('2026-12-04T10:00:00'))`],
      { env: { ...process.env, TZ: 'America/Chicago' } }
    );
    assert.equal(Number(String(out).trim()), Date.UTC(2026, 11, 4, 10));
  });

  it('E09: a later download action does not hide the play action', () => {
    const play = remoteAction({ timestamp: '2027-01-15T08:00:00' });
    const download = remoteAction({ action: 'download', timestamp: '2027-01-15T09:00:00' });
    const latest = selectLatestStateActions([play, download]);
    assert.equal(latest.byGuid.get(`${FEED}::g1`), play);
  });

  it('E23: an action without a local episode comes back unmatched', () => {
    const res = applyRemoteActions(
      [makeEpisode()],
      [remoteAction({ guid: 'not-fetched-yet', episode: 'https://cdn.example.com/new.mp3' })],
      actionCtx
    );
    assert.equal(res.changed.length, 0);
    assert.equal(res.unmatched.length, 1);
  });

  it('E23: an unmatched action applies once its episode appears', () => {
    const action = remoteAction({ guid: 'g_new', episode: 'https://cdn.example.com/new.mp3' });
    const pending = pendingFromGPodderActions([action], [], T0);
    const appeared = makeEpisode({ id: 'ep_new', guid: 'g_new', mediaUrl: 'https://cdn.example.com/new.mp3' });
    const res = resolvePendingStates(pending, [appeared], actionCtx);
    assert.equal(res.changed[0].positionMs, 600_000);
    assert.deepEqual(res.consumedKeys, [pending[0].key]);
  });

  it('E23: the gPodder backlog is bounded', () => {
    const many = Array.from({ length: MAX_PENDING_GPODDER_ROWS + 5 }, (_, i) =>
      remoteAction({ guid: `g${i}` })
    );
    const pending = pendingFromGPodderActions(many, [], T0);
    assert.equal(prunePendingStates(pending, T0).length, MAX_PENDING_GPODDER_ROWS);
  });

  it('E07: an ack keeps a newer same-id play action queued during upload', () => {
    const base: SyncEpisodeAction = {
      id: 'sync_play_ep_1',
      podcastUrl: FEED,
      episodeUrl: 'https://cdn.example.com/ep1.mp3',
      action: 'play',
      timestamp: '2027-01-15T08:00:00',
      position: 100,
      synced: false,
    };
    const newer = { ...base, timestamp: '2027-01-15T08:00:05', position: 105 };
    assert.deepEqual(pruneAcknowledgedActions([newer], [base]), [newer]);
    assert.deepEqual(pruneAcknowledgedActions([base], [base]), []);
  });

  it('E10: a failed remote add stays pending across a cursor advance', () => {
    const firstSync = planRemoteAdds([], ['https://a.example/feed'], []);
    assert.deepEqual(firstSync, ['https://a.example/feed']);
    const failed = firstSync;
    assert.deepEqual(planRemoteAdds(failed, [], []), ['https://a.example/feed']);
    assert.deepEqual(planRemoteAdds(failed, [], ['https://a.example/feed']), []);
  });

  it('E10: a local unsubscribe still uploading cancels a failed add retry', () => {
    const feed = 'https://a.example/feed';
    assert.deepEqual(planRemoteAdds([feed], [], [], [feed]), []);
    assert.deepEqual(planRemoteAdds([feed], [], [], ['https://b.example/feed']), [feed]);
  });

  it('E23: an older action uploaded late never replaces a newer stored one', () => {
    const newer = remoteAction({ guid: 'g_new', timestamp: '2027-01-15T09:00:00', position: 900 });
    const stored = pendingFromGPodderActions([newer], [], T0);
    const older = remoteAction({ guid: 'g_new', timestamp: '2027-01-15T08:00:00', position: 100 });
    assert.deepEqual(pendingFromGPodderActions([older], stored, T0 + 1), []);
    const newest = remoteAction({ guid: 'g_new', timestamp: '2027-01-15T10:00:00', position: 1200 });
    const replaced = pendingFromGPodderActions([newest], stored, T0 + 1);
    assert.equal(replaced[0].action?.position, 1200);
    assert.equal(replaced[0].createdAt, T0);
  });

  it('E75: waiting states follow a feed move', () => {
    const moved = 'https://new.example.com/feed.xml';
    const restore = pendingFromRestoreStates(
      [{ podcastFeedUrl: FEED, guid: 'g1', positionMs: 42_000, isPlayed: false, isStarred: false, bookmarks: [] }],
      T0,
      T0
    );
    const ep2 = 'https://cdn.example.com/ep2.mp3';
    const gpodder = pendingFromGPodderActions([remoteAction({ guid: 'g2', episode: ep2 })], [], T0);
    const other = pendingFromRestoreStates(
      [{ podcastFeedUrl: 'https://other.example/feed', guid: 'z', positionMs: 1, isPlayed: false, isStarred: false, bookmarks: [] }],
      T0,
      T0
    );
    const res = movePendingStatesToFeed([...restore, ...gpodder, ...other], FEED, moved);
    assert.deepEqual(res.removedKeys, [restore[0].key, gpodder[0].key]);
    const episodes = [makeEpisode(), makeEpisode({ id: 'ep_2', guid: 'g2', mediaUrl: ep2 })];
    const ctx = { ...actionCtx, feedUrlByPodcastId: new Map([['pod_1', moved]]) };
    const applied = resolvePendingStates(res.moved, episodes, ctx);
    assert.equal(applied.consumedKeys.length, 2);
    assert.equal(resolvePendingStates([...restore, ...gpodder], episodes, ctx).consumedKeys.length, 0);
  });

  it('E75: a newer state already waiting under the new address wins a move', () => {
    const moved = 'https://new.example.com/feed.xml';
    const state = { guid: 'g1', positionMs: 1, isPlayed: false, isStarred: false, bookmarks: [] };
    const older = pendingFromRestoreStates([{ ...state, podcastFeedUrl: FEED, updatedAt: T0 }], T0, T0);
    const newer = pendingFromRestoreStates([{ ...state, podcastFeedUrl: moved, updatedAt: T0 + 5 }], T0, T0);
    const res = movePendingStatesToFeed([...older, ...newer], FEED, moved);
    assert.deepEqual(res.moved, []);
    assert.deepEqual(res.removedKeys, [older[0].key]);
  });

  it('a show a restore skipped for a reused address leaves no state waiting at its old address', () => {
    const OLD = 'https://old.example.com/feed.xml';
    const MOVED = 'https://new.example.com/feed.xml';
    const OTHER = 'https://other.example/feed';
    const state = { guid: 'g1', positionMs: 42_000, isPlayed: false, isStarred: false, bookmarks: [] };
    const states = [
      { ...state, podcastFeedUrl: 'HTTPS://Old.Example.com/feed.xml' },
      { ...state, guid: 'g2', podcastFeedUrl: OLD },
      { ...state, guid: 'g2', podcastFeedUrl: MOVED, positionMs: 7 },
      { ...state, guid: 'z', podcastFeedUrl: OTHER },
    ];
    const toMoved = statesOfSkippedShows(states, new Map([[OLD, MOVED]]));
    assert.deepEqual(
      toMoved.map((s) => [s.podcastFeedUrl, s.guid, s.positionMs]),
      [[MOVED, 'g1', 42_000], [MOVED, 'g2', 7], [OTHER, 'z', 42_000]],
      'the moved show takes g1; its own g2 wins over the old address\'s'
    );
    // An unknown moved address cannot take them: the old address's states are dropped.
    const dropped = statesOfSkippedShows(states, new Map([[OLD, undefined]]));
    assert.deepEqual(dropped.map((s) => s.guid), ['g2', 'z']);
    for (const kept of [toMoved, dropped]) {
      const pending = pendingFromRestoreStates(kept, T0, T0);
      assert.ok(pending.every((p) => p.podcastFeedUrl !== OLD), 'nothing waits under the old address');
    }
    assert.equal(statesOfSkippedShows(states, new Map()), states, 'no skipped show: unchanged');
  });

  it('a skipped show\'s states never go to a show the backup lists itself', () => {
    const OLD = 'https://old.example.com/feed.xml';
    const NEW = 'https://new.example.com/feed.xml';
    const A_ID = stableId('pod', OLD);
    const movedA = { movedShowFeedUrl: NEW, movedShowId: A_ID };
    const state = { guid: 'g1', positionMs: 42_000, isPlayed: false, isStarred: false, bookmarks: [] };
    // The backup lists A at NEW and B at OLD: B reused the old address, so it is another show.
    const backupFeedUrls = feedUrlsOfRestoredShows([
      { feedUrl: 'HTTPS://New.Example.com/feed.xml' },
      { feedUrl: OLD },
      { feedUrl: 'local://imported', isImportedMedia: true },
    ]);
    assert.deepEqual([...backupFeedUrls], [NEW, OLD]);
    const target = skippedShowStatesTarget(A_ID, movedA, backupFeedUrls);
    assert.equal(target, undefined, 'even with the moved show\'s id');
    const states = [
      { ...state, podcastFeedUrl: NEW, guid: 'a1' },
      { ...state, podcastFeedUrl: OLD, guid: 'b1' },
    ];
    const kept = statesOfSkippedShows(states, new Map([[OLD, target]]));
    assert.deepEqual(kept, [states[0]], 'B\'s states are dropped; A\'s are untouched');
    // A backup without the moved show gives the skipped show's states to it.
    assert.equal(skippedShowStatesTarget(A_ID, movedA, feedUrlsOfRestoredShows([{ feedUrl: OLD }])), NEW);
    assert.equal(skippedShowStatesTarget(A_ID, {}, new Set()), undefined);
  });

  it('a skipped show\'s states move only when the backup record is the moved show itself', () => {
    const X = 'https://x.example.com/feed.xml';
    const Y = 'https://y.example.com/feed.xml';
    const Z = 'https://z.example.com/feed.xml';
    // A moved from X to Y here, so its id comes from X.
    const movedA = { movedShowFeedUrl: Y, movedShowId: stableId('pod', X) };
    const state = { guid: 'g1', positionMs: 42_000, isPlayed: false, isStarred: false, bookmarks: [] };
    // The backup lists only B, which moved from Z to X on its own device: its id comes from Z.
    const backupFeedUrls = feedUrlsOfRestoredShows([{ feedUrl: X }]);
    const forB = skippedShowStatesTarget(stableId('pod', Z), movedA, backupFeedUrls);
    assert.equal(forB, undefined, 'another show: its states are dropped');
    const states = [
      { ...state, podcastFeedUrl: Y },
      { ...state, podcastFeedUrl: X, positionMs: 1 },
    ];
    assert.deepEqual(statesOfSkippedShows(states, new Map([[X, forB]])), [states[0]], 'A is untouched');
    // The same show from before its move: its states go to A at Y.
    const forA = skippedShowStatesTarget(stableId('pod', X), movedA, backupFeedUrls);
    assert.equal(forA, Y);
    const moved = statesOfSkippedShows([{ ...state, podcastFeedUrl: X, guid: 'g2' }], new Map([[X, forA]]));
    assert.deepEqual(moved.map((s) => [s.podcastFeedUrl, s.guid]), [[Y, 'g2']]);
    assert.equal(skippedShowStatesTarget(undefined, movedA, backupFeedUrls), undefined, 'no backup id: dropped');
  });

  it('a JSON backup record without an id never moves its states to the moved show', () => {
    const X = 'https://x.example.com/feed.xml';
    const Y = 'https://y.example.com/feed.xml';
    const A_ID = stableId('pod', X);
    const movedA = { movedShowFeedUrl: Y, movedShowId: A_ID };
    const state = { podcastFeedUrl: X, guid: 'g1', positionMs: 5, isPlayed: false, isStarred: false, bookmarks: [] };
    const backupWith = (podcast: Record<string, unknown>) =>
      parsePineBackup(
        JSON.stringify({ schemaVersion: 1, settings: {}, podcasts: [podcast], playlists: [], episodeStates: [state] })
      );
    // B at X lists no id: SQLite gets the filled one, but it names no library show.
    const idless = backupWith({ feedUrl: X, title: 'B' });
    assert.equal(idless.podcasts[0].id, A_ID, 'the filled id equals the moved show\'s');
    assert.deepEqual(idless.listedPodcastIds, [undefined]);
    const forB = skippedShowStatesTarget(idless.listedPodcastIds[0], movedA, feedUrlsOfRestoredShows(idless.podcasts));
    assert.equal(forB, undefined);
    const yState = { ...state, podcastFeedUrl: Y, positionMs: 99 };
    assert.deepEqual(statesOfSkippedShows([...idless.episodeStates, yState], new Map([[X, forB]])), [yState], 'A is untouched');
    // A record whose own id is A's is A from before its move: its states go to A at Y.
    const listed = backupWith({ id: A_ID, feedUrl: X, title: 'A' });
    assert.deepEqual(listed.listedPodcastIds, [A_ID]);
    const forA = skippedShowStatesTarget(listed.listedPodcastIds[0], movedA, feedUrlsOfRestoredShows(listed.podcasts));
    assert.equal(forA, Y);
    assert.deepEqual(statesOfSkippedShows(listed.episodeStates, new Map([[X, forA]])).map((st) => st.podcastFeedUrl), [Y]);
    assert.deepEqual(backupWith({ id: '', feedUrl: X, title: 'B' }).listedPodcastIds, [undefined], 'an empty id is none');
  });

  it('a malformed backup show is left out of the restored feeds, and never aborts the restore', () => {
    const VALID = 'https://feeds.example.com/valid.xml';
    const podcasts = [{ feedUrl: VALID }, { title: 'No feed' }, { feedUrl: 42 }, { feedUrl: '' }, { feedUrl: '   ' }, null, 'junk'];
    let urls: Set<string> | undefined;
    assert.doesNotThrow(() => {
      urls = feedUrlsOfRestoredShows(podcasts);
    });
    assert.deepEqual([...(urls ?? [])], [VALID]);
  });

  it('E12/E15: bulk marks build one action per episode; new has no play fields', () => {
    const pods = new Map([['pod_1', makePodcast()]]);
    const eps = [makeEpisode({ id: 'a' }), makeEpisode({ id: 'b' })];
    const unplayed = buildPlayedStateActions(eps, pods, false, T0);
    assert.equal(unplayed.length, 2);
    for (const a of unplayed) {
      assert.equal(a.action, 'new');
      assert.equal(a.started, undefined);
      assert.equal(a.position, undefined);
      assert.equal(a.total, undefined);
    }
    const played = buildPlayedStateActions(eps, pods, true, T0);
    assert.equal(played[0].position, 3600);
  });

  it('E15: the payload carries play-only fields only for play', () => {
    const action: SyncEpisodeAction = {
      id: 'x',
      podcastUrl: FEED,
      episodeUrl: 'https://cdn.example.com/ep1.mp3',
      action: 'new',
      timestamp: '2027-01-15T08:00:00',
      started: 0,
      position: 0,
      total: 10,
      synced: false,
    };
    for (const kind of ['new', 'download', 'delete'] as const) {
      const payload = toGPodderPayload({ ...action, action: kind }, 'dev');
      assert.ok(!('started' in payload) && !('position' in payload) && !('total' in payload));
    }
    assert.equal((toGPodderPayload({ ...action, action: 'play' }, 'dev') as { total?: number }).total, 10);
  });

  it('E15: a rejected row is dropped so it cannot block the queue', async () => {
    const origFetch = globalThis.fetch;
    const posted: number[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.includes('/episodes')) {
        const rows = JSON.parse(String(init.body)) as unknown[];
        posted.push(rows.length);
        const bad = rows.some((r) => (r as { guid?: string }).guid === 'bad');
        return new Response('{}', { status: bad ? 400 : 200 });
      }
      const body = url.includes('/episodes') ? { actions: [], timestamp: 1 } : { add: [], remove: [], timestamp: 1 };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    try {
      const good: SyncEpisodeAction = {
        id: 'good',
        podcastUrl: FEED,
        episodeUrl: 'https://cdn.example.com/1.mp3',
        guid: 'ok',
        action: 'play',
        timestamp: '2027-01-15T08:00:00',
        position: 1,
        synced: false,
      };
      const bad = { ...good, id: 'bad', guid: 'bad' };
      const res = await performGPodderSync(
        { ...DEFAULT_GLOBAL_SETTINGS.gpodder, enabled: true, username: 'u', deviceId: 'd' },
        'pw',
        [],
        [],
        [good, bad]
      );
      assert.deepEqual(posted, [2, 1, 1]);
      assert.deepEqual(res.actionsUploaded.map((a) => a.id), ['good', 'bad']);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('E21: a second sync call joins the one in flight', async () => {
    const flight = createSingleFlight<number>();
    let runs = 0;
    const task = async () => {
      runs++;
      await new Promise((r) => setTimeout(r, 5));
      return runs;
    };
    const [a, b] = await Promise.all([flight(task), flight(task)]);
    assert.equal(runs, 1);
    assert.equal(a, b);
    await flight(task);
    assert.equal(runs, 2);
  });
});

describe('gPodder credentials (UI-01)', () => {
  const saved = { serverUrl: 'https://a.example', username: 'alice', hasPassword: true };

  it('identity change with no typed password uses no password and clears the stored one', () => {
    const decision = resolveGPodderCredential({
      saved,
      next: { serverUrl: 'https://b.example', username: 'alice' },
      typedPassword: '',
    });
    assert.deepEqual(decision, { source: 'none', clearStored: true, hasPassword: false });
  });

  it('same identity with a saved password uses the stored one', () => {
    const decision = resolveGPodderCredential({
      saved: { ...saved, serverUrl: 'https://A.example/' },
      next: { serverUrl: 'https://a.example', username: ' alice ' },
      typedPassword: '',
    });
    assert.equal(decision.source, 'stored');
  });

  it('a stored secret is released only for its own server and user', () => {
    const raw = bindGPodderSecret({ serverUrl: 'https://a.example', username: 'alice' }, 'pw');
    assert.equal(unlockGPodderSecret(raw, saved), 'pw');
    assert.equal(unlockGPodderSecret(raw, { ...saved, serverUrl: 'https://b.example' }), undefined);
    assert.equal(unlockGPodderSecret(raw, { ...saved, hasPassword: false }), undefined);
    assert.equal(unlockGPodderSecret('legacy-pw', { ...saved, hasPassword: false }), undefined);
    assert.equal(unlockGPodderSecret('legacy-pw', saved), 'legacy-pw');
  });

});

describe('Backup and restore (E02, E16, E19, E25, UI-06)', () => {
  it('E02: partitionEpisodeStates splits states with and without a local episode', () => {
    const states = [
      { podcastFeedUrl: FEED, guid: 'g1' },
      { podcastFeedUrl: FEED, guid: 'dropped-from-feed' },
    ];
    const res = partitionEpisodeStates(states, [makeEpisode()], new Map([['pod_1', FEED]]));
    assert.deepEqual(res.apply.map((a) => a.state.guid), ['g1']);
    assert.deepEqual(res.pending.map((s) => s.guid), ['dropped-from-feed']);
  });

  it('E02: the cloud snapshot keeps pending states, also for shows not subscribed yet', () => {
    const snap = buildCloudBackupSnapshot({
      deviceId: 'dev',
      settings: DEFAULT_GLOBAL_SETTINGS,
      podcasts: [makePodcast()],
      episodes: [],
      playlists: [],
      pendingEpisodeStates: [
        { podcastFeedUrl: FEED, guid: 'old', positionMs: 5, isPlayed: true, isStarred: true, bookmarks: [] },
        { podcastFeedUrl: 'https://unsubscribed.example/feed', guid: 'x', positionMs: 0, isPlayed: true, isStarred: false, bookmarks: [] },
      ],
      nowMs: T0,
    });
    assert.deepEqual(snap.episodeStates?.map((s) => s.guid), ['old', 'x']);
  });

  it('E02: a JSON export keeps pending states for a show not subscribed yet', () => {
    const waiting = { podcastFeedUrl: 'https://later.example/feed', guid: 'x', positionMs: 5, isPlayed: false, isStarred: false, bookmarks: [] };
    const json = serializePineBackup(DEFAULT_GLOBAL_SETTINGS, [], [], [], [waiting]);
    assert.deepEqual(parsePineBackup(json).episodeStates.map((s) => s.guid), ['x']);
  });

  it('E02: a pending restored state applies when its episode appears', () => {
    const pending = pendingFromRestoreStates(
      [{ podcastFeedUrl: FEED, guid: 'g1', positionMs: 42_000, isPlayed: false, isStarred: true, bookmarks: [] }],
      T0,
      T0
    );
    const res = resolvePendingStates(pending, [makeEpisode()], actionCtx);
    assert.equal(res.changed[0].positionMs, 42_000);
    assert.equal(res.changed[0].isStarred, true);
    assert.equal(res.changed[0].updatedAt, T0);
    assert.deepEqual(res.consumedKeys, [pending[0].key]);
  });

  it('E16: missing playlist fields and wrong-typed settings get defaults before restore', () => {
    const json = JSON.stringify({
      schemaVersion: 1,
      exportedAt: '2026-12-01T00:00:00.000Z',
      app: 'Spruce',
      settings: { speedCyclePresets: null, skipForwardSeconds: '30', theme: 'dark' },
      podcasts: [{ feedUrl: FEED, title: 'Show' }],
      playlists: [{ id: 'pl_x', name: 'Bare' }],
      episodeStates: [{ podcastFeedUrl: FEED, guid: 'g1', positionMs: 5, bookmarks: [{ bad: true }] }],
    });
    const backup = parsePineBackup(json);
    assert.deepEqual(backup.settings.speedCyclePresets, DEFAULT_GLOBAL_SETTINGS.speedCyclePresets);
    assert.equal(backup.settings.skipForwardSeconds, DEFAULT_GLOBAL_SETTINGS.skipForwardSeconds);
    assert.equal(backup.settings.theme, 'dark');
    assert.equal(backup.settings.gpodder.serverUrl, DEFAULT_GLOBAL_SETTINGS.gpodder.serverUrl);
    const pl = backup.playlists[0];
    assert.equal(pl.icon, 'list');
    assert.deepEqual(pl.manualEpisodeIds, []);
    assert.equal(typeof pl.createdAt, 'number');
    assert.equal(backup.podcasts[0].author, '');
    assert.deepEqual(backup.podcasts[0].categories, []);
    assert.equal(backup.podcasts[0].settings.priority, DEFAULT_PODCAST_SETTINGS.priority);
    assert.equal(backup.episodeStates[0].isPlayed, false);
    assert.deepEqual(backup.episodeStates[0].bookmarks, []);
  });

  it('UI-06: summarizePineBackup reports the date and counts without changing anything', () => {
    const json = serializePineBackup(
      DEFAULT_GLOBAL_SETTINGS,
      [makePodcast()],
      [makeEpisode({ isPlayed: true })],
      [makePlaylist()]
    );
    const backup = parsePineBackup(json);
    const summary = summarizePineBackup(backup);
    assert.equal(summary.podcastCount, 1);
    assert.equal(summary.playlistCount, 1);
    assert.equal(summary.episodeStateCount, 1);
    assert.ok(summary.exportedAtMs && summary.exportedAtMs > 0);
  });

  it('E19: reads fall back to the previous snapshot when the main file is torn', () => {
    const good = serializeCloudBackupSnapshot(
      buildCloudBackupSnapshot({
        deviceId: 'dev_prev',
        settings: DEFAULT_GLOBAL_SETTINGS,
        podcasts: [],
        episodes: [],
        playlists: [],
        nowMs: T0,
      })
    );
    assert.deepEqual(CLOUD_BACKUP_READ_ORDER.slice(1), [
      `${CLOUD_BACKUP_READ_ORDER[0]}.bak`,
      `${CLOUD_BACKUP_READ_ORDER[0]}.tmp`,
    ]);
    assert.equal(pickFirstValidSnapshot(['{"trunc', good, null])?.deviceId, 'dev_prev');
    assert.equal(pickFirstValidSnapshot([null, null, null]), null);
  });


  it('E25: a restored credit key never replaces an unverified local key', () => {
    const base = { restoredKey: 'pine_restored', localKey: 'pine_local' };
    assert.equal(shouldAdoptRestoredCreditKey({ ...base, localLiveBalanceMicros: null }), false);
    assert.equal(shouldAdoptRestoredCreditKey({ ...base, localLiveBalanceMicros: 5 }), false);
    assert.equal(shouldAdoptRestoredCreditKey({ ...base, localLiveBalanceMicros: 0 }), true);
    assert.equal(shouldAdoptRestoredCreditKey({ ...base, localKey: null, localLiveBalanceMicros: null }), true);
  });
});

describe('Unsubscribe (E43, E88)', () => {
  const emptySlice = {
    podcasts: [] as Podcast[],
    episodes: [] as Episode[],
    playlists: [] as Playlist[],
    tombstones: { unsubscribedFeeds: {}, deletedPlaylists: {}, deletedBookmarks: {} },
    subscriptionDeltas: [],
    queueEpisodeIds: [] as string[],
    downloadProgressById: {} as Record<string, number>,
    downloadMetricsById: {},
    silentStreamCacheById: {},
  };

  it('E88: two quick unsubscribes keep both tombstones and deltas', () => {
    const a = makePodcast({ id: 'pod_a', feedUrl: 'https://a.example/feed' });
    const b = makePodcast({ id: 'pod_b', feedUrl: 'https://b.example/feed' });
    const slice = { ...emptySlice, podcasts: [a, b] };
    const first = planUnsubscribe(slice, a, { deletedAt: T0, recordDelta: true });
    const second = planUnsubscribe(first.next, b, { deletedAt: T0 + 1, recordDelta: true });
    assert.deepEqual(Object.keys(second.next.tombstones.unsubscribedFeeds).sort(), [
      'https://a.example/feed',
      'https://b.example/feed',
    ]);
    assert.equal(second.next.subscriptionDeltas.length, 2);
    assert.equal(second.next.podcasts.length, 0);
  });

  it('E43/E88: removes episode rows from playlists, queue and download maps', () => {
    const pod = makePodcast();
    const slice = {
      ...emptySlice,
      podcasts: [pod],
      episodes: [makeEpisode()],
      playlists: [makePlaylist({ manualEpisodeIds: ['ep_1', 'other'] })],
      queueEpisodeIds: ['ep_1'],
      downloadProgressById: { ep_1: 0.5, other: 0.1 },
    };
    const plan = planUnsubscribe(slice, pod, { deletedAt: T0, recordDelta: false });
    assert.deepEqual(plan.next.playlists[0].manualEpisodeIds, ['other']);
    assert.equal(plan.changedPlaylists.length, 1);
    assert.deepEqual(plan.next.queueEpisodeIds, []);
    assert.deepEqual(plan.next.downloadProgressById, { other: 0.1 });
    assert.equal(plan.delta, null);
    assert.deepEqual(pruneDownloadMaps({ a: 1 }, new Set(['b'])), { a: 1 });
  });

  it('imported media gets no tombstone', () => {
    const pod = makePodcast({ isImportedMedia: true });
    const plan = planUnsubscribe({ ...emptySlice, podcasts: [pod] }, pod, { deletedAt: T0, recordDelta: true });
    assert.deepEqual(plan.next.tombstones.unsubscribedFeeds, {});
    assert.equal(plan.delta, null);
  });
});

const RSS_HEAD = `<?xml version="1.0"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:podcast="https://podcastindex.org/namespace/1.0">
<channel>`;

describe('Feed parsing (E68, E69, E72, E74, E75)', () => {
  it('E72: titles and author are entity-decoded', () => {
    const xml = `${RSS_HEAD}
      <title>It&#8217;s a Show</title>
      <itunes:author>Tom &amp;amp; Jerry</itunes:author>
      <item><guid>1</guid><title>Don&#8217;t&amp;nbsp;Stop</title>
        <enclosure url="https://cdn.example.com/1.mp3" type="audio/mpeg" /></item>
    </channel></rss>`;
    const parsed = parsePodcastFeedXml(xml, FEED);
    assert.equal(parsed.podcast.title, 'It’s a Show');
    assert.equal(parsed.podcast.author, 'Tom & Jerry');
    assert.match(parsed.episodes[0].title, /^Don’t\s+Stop$/u);
  });

  it('E68/E69: relative chapters and enclosures resolve against the served URL', () => {
    const xml = `${RSS_HEAD}<title>S</title>
      <item><guid>1</guid><title>E</title>
        <enclosure url="media/1.mp3" type="audio/mpeg" />
        <podcast:chapters url="chapters/1.json" type="application/json+chapters" /></item>
    </channel></rss>`;
    const parsed = parsePodcastFeedXml(xml, FEED, undefined, {
      baseUrl: 'https://cdn.moved.example/podcast/feed.xml',
    });
    assert.equal(parsed.episodes[0].mediaUrl, 'https://cdn.moved.example/podcast/media/1.mp3');
    assert.equal(parsed.episodes[0].chaptersUrl, 'https://cdn.moved.example/podcast/chapters/1.json');
    assert.equal(parsed.podcast.feedUrl, FEED);
    const noBase = parsePodcastFeedXml(xml, FEED);
    assert.equal(noBase.episodes[0].chaptersUrl, 'https://feeds.example.com/chapters/1.json');
  });

  it('E74: an item without a GUID keeps its id when the media token rotates', () => {
    const feed = (token: string) => `${RSS_HEAD}<title>S</title>
      <item><title>E1</title><pubDate>Tue, 03 Jun 2025 09:00:00 GMT</pubDate>
        <enclosure url="https://cdn.example.com/1.mp3?token=${token}" type="audio/mpeg" /></item>
    </channel></rss>`;
    const first = parsePodcastFeedXml(feed('aaa'), FEED);
    const second = parsePodcastFeedXml(feed('bbb'), FEED);
    assert.equal(first.episodes[0].id, second.episodes[0].id);
    assert.equal(
      deriveFallbackGuid({ link: '', title: 't', pubDate: 0, mediaUrl: 'https://x/1.mp3?t=1' }),
      'https://x/1.mp3'
    );
  });

  it('E74: an existing media-URL GUID is kept so stored ids do not change', () => {
    const legacy = 'https://cdn.example.com/1.mp3?token=aaa';
    assert.equal(
      deriveFallbackGuid({
        link: 'https://site/ep1',
        title: 't',
        pubDate: T0,
        mediaUrl: legacy,
        guidByMediaUrl: new Map([[legacy, legacy]]),
      }),
      legacy
    );
  });

  it('E74: a link shared by every item is not used as a GUID', () => {
    const xml = `${RSS_HEAD}<title>S</title>
      <item><title>A</title><link>https://site.example/</link><pubDate>Tue, 03 Jun 2025 09:00:00 GMT</pubDate>
        <enclosure url="https://cdn.example.com/a.mp3" type="audio/mpeg" /></item>
      <item><title>B</title><link>https://site.example/</link><pubDate>Wed, 04 Jun 2025 09:00:00 GMT</pubDate>
        <enclosure url="https://cdn.example.com/b.mp3" type="audio/mpeg" /></item>
    </channel></rss>`;
    assert.equal(parsePodcastFeedXml(xml, FEED).episodes.length, 2);
  });

  it('E74: items that share a media path keep the query that tells them apart', () => {
    const rss = `${RSS_HEAD}<title>S</title>
      <item><title>A</title><enclosure url="https://example.test/download.php?episode=1" type="audio/mpeg" /></item>
      <item><title>B</title><enclosure url="https://example.test/download.php?episode=2" type="audio/mpeg" /></item>
    </channel></rss>`;
    assert.deepEqual(
      parsePodcastFeedXml(rss, FEED).episodes.map((e) => e.guid),
      ['https://example.test/download.php?episode=1', 'https://example.test/download.php?episode=2']
    );
    const ep1 = 'https://example.test/download.php?episode=1';
    const stored = new Map([[ep1, 'https://example.test/download.php']]);
    assert.deepEqual(
      parsePodcastFeedXml(rss, FEED, undefined, { guidByMediaUrl: stored }).episodes.map((e) => e.guid),
      ['https://example.test/download.php', 'https://example.test/download.php?episode=2'],
      'a stored GUID survives a new sibling on the same path'
    );
    const atom = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>S</title>
      <entry><title>A</title><link rel="enclosure" href="https://example.test/get?id=1" type="audio/mpeg" /></entry>
      <entry><title>B</title><link rel="enclosure" href="https://example.test/get?id=2" type="audio/mpeg" /></entry>
    </feed>`;
    assert.equal(parsePodcastFeedXml(atom, FEED).episodes.length, 2);
  });

  it('E75: the parser exposes itunes:new-feed-url', () => {
    const xml = `${RSS_HEAD}<title>S</title>
      <itunes:new-feed-url>https://new.example.com/feed.xml</itunes:new-feed-url>
    </channel></rss>`;
    assert.equal(parsePodcastFeedXml(xml, FEED).newFeedUrl, 'https://new.example.com/feed.xml');
    const same = `${RSS_HEAD}<title>S</title><itunes:new-feed-url>${FEED}</itunes:new-feed-url></channel></rss>`;
    assert.equal(parsePodcastFeedXml(same, FEED).newFeedUrl, undefined);
  });
});

describe('Bounded fetch (E77, E79)', () => {
  async function withFetch<T>(impl: typeof fetch, run: () => Promise<T>): Promise<T> {
    const orig = globalThis.fetch;
    globalThis.fetch = impl;
    try {
      return await run();
    } finally {
      globalThis.fetch = orig;
    }
  }

  it('E77: a stalled body rejects at the deadline', async () => {
    const stalled = (async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('<rss>'));
          },
        }),
        { status: 200 }
      )) as typeof fetch;
    const started = Date.now();
    await withFetch(stalled, () =>
      assert.rejects(
        () => fetchTextWithDeadline(FEED, {}, { timeoutMs: 50, maxBytes: 1024 }),
        /timed out/
      )
    );
    assert.ok(Date.now() - started < 2000);
  });

  it('E79: a body over the cap aborts while streaming', async () => {
    let pulls = 0;
    const endless = (async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            pulls++;
            controller.enqueue(new Uint8Array(512));
          },
        }),
        { status: 200 }
      )) as typeof fetch;
    await withFetch(endless, () =>
      assert.rejects(
        () => fetchTextWithDeadline(FEED, {}, { timeoutMs: 5000, maxBytes: 2048 }),
        /size limit/
      )
    );
    assert.ok(pulls < 50);
  });

  it('E79: an oversized declared length aborts the request', async () => {
    let signal: AbortSignal | null | undefined;
    const big = (async (_input: string | URL | Request, init?: RequestInit) => {
      signal = init?.signal;
      return new Response(new ReadableStream({ pull() {} }), {
        status: 200,
        headers: { 'content-length': '999999' },
      });
    }) as typeof fetch;
    await withFetch(big, () =>
      assert.rejects(
        () => fetchTextWithDeadline(FEED, {}, { timeoutMs: 5000, maxBytes: 1024 }),
        /size limit/
      )
    );
    assert.equal(signal?.aborted, true);
  });

  it('reads a normal body', async () => {
    const ok = (async () => new Response('<rss/>', { status: 200 })) as typeof fetch;
    const res = await withFetch(ok, () =>
      fetchTextWithDeadline(FEED, {}, { timeoutMs: 1000, maxBytes: 1024 })
    );
    assert.equal(res.text, '<rss/>');
  });
});

function loadRuntimeTsModule(
  relPath: string,
  stubs: Record<string, unknown>
): Record<string, unknown> {
  const repoRoot = path.resolve(__dirname, '../../..');
  const nodeRequire = createRequire(__filename);
  const cache = new Map<string, { exports: Record<string, unknown> }>();

  const loadAbs = (absPath: string): Record<string, unknown> => {
    const resolved =
      absPath.endsWith('.ts') || absPath.endsWith('.tsx')
        ? absPath
        : fs.existsSync(`${absPath}.ts`)
          ? `${absPath}.ts`
          : `${absPath}.tsx`;
    const hit = cache.get(resolved);
    if (hit) return hit.exports;

    const source = fs.readFileSync(resolved, 'utf8');
    const transpiled = ts.transpileModule(source, {
      fileName: resolved,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    }).outputText;

    const mod: { exports: Record<string, unknown> } = { exports: {} };
    cache.set(resolved, mod);

    const localRequire = (spec: string): unknown => {
      if (Object.prototype.hasOwnProperty.call(stubs, spec)) return stubs[spec];
      for (const [k, v] of Object.entries(stubs)) {
        if (k.startsWith('suffix:') && spec.endsWith(k.slice('suffix:'.length))) return v;
      }
      if (spec.startsWith('.')) {
        const target = path.resolve(path.dirname(resolved), spec);
        if (fs.existsSync(`${target}.ts`) || fs.existsSync(`${target}.tsx`)) {
          return loadAbs(target);
        }
        if (target.endsWith('.json') && fs.existsSync(target)) {
          return JSON.parse(fs.readFileSync(target, 'utf8'));
        }
      }
      return nodeRequire(spec);
    };

    const fn = vm.runInThisContext(
      `(function (exports, require, module, __filename, __dirname) {\n${transpiled}\n})`,
      { filename: resolved }
    ) as (
      exports: Record<string, unknown>,
      req: (spec: string) => unknown,
      moduleObj: { exports: Record<string, unknown> },
      filename: string,
      dirname: string
    ) => void;
    fn(mod.exports, localRequire, mod, resolved, path.dirname(resolved));
    return mod.exports;
  };

  return loadAbs(path.join(repoRoot, relPath));
}

describe('Battery audit: SQLite WAL, refresh diff-skip, log batch prune & kv metadata', () => {
  it('sets PRAGMA synchronous = NORMAL, skips unchanged refreshed rows, batches addLog prune, and hydrates kv metadata', async () => {
    const sqlite = new DatabaseSync(':memory:');
    const execSqls: string[] = [];
    const runSqls: string[] = [];
    let exclusiveTxCount = 0;

    interface FakeSqliteDb {
      execAsync: (sql: string) => Promise<void>;
      runAsync: (sql: string, params?: (string | number | null)[]) => Promise<{ changes: number }>;
      getFirstAsync: <T>(sql: string, params?: (string | number | null)[]) => Promise<T | null>;
      getAllAsync: <T>(sql: string, params?: (string | number | null)[]) => Promise<T[]>;
      withExclusiveTransactionAsync: (fn: (txn: FakeSqliteDb) => Promise<void>) => Promise<void>;
    }
    const fakeDb: FakeSqliteDb = {
      execAsync: async (sql: string) => {
        execSqls.push(sql);
        sqlite.exec(sql);
      },
      runAsync: async (sql: string, params: (string | number | null)[] = []) => {
        runSqls.push(sql);
        return { changes: Number(sqlite.prepare(sql).run(...params).changes) };
      },
      getFirstAsync: async <T>(sql: string, params: (string | number | null)[] = []) =>
        (sqlite.prepare(sql).get(...params) as T | undefined) ?? null,
      getAllAsync: async <T>(sql: string, params: (string | number | null)[] = []) =>
        sqlite.prepare(sql).all(...params) as T[],
      withExclusiveTransactionAsync: async (fn: (txn: FakeSqliteDb) => Promise<void>) => {
        exclusiveTxCount += 1;
        sqlite.exec('BEGIN');
        try {
          await fn(fakeDb);
          sqlite.exec('COMMIT');
        } catch (err) {
          sqlite.exec('ROLLBACK');
          throw err;
        }
      },
    };

    try {
      const dbMod = loadRuntimeTsModule('src/engine/storage/database.ts', {
        'expo-sqlite': { openDatabaseAsync: async () => fakeDb },
        'suffix:modules/pine-system-volume': {
          excludePodcastDatabaseFromICloudBackup: () => {},
        },
      }) as {
        PineDatabase: {
          loadAll: () => Promise<{
            settings: typeof DEFAULT_GLOBAL_SETTINGS;
            smartSpeedSavedSeconds: number;
            v4vCheckCache: {
              feedCheckedAt: Record<string, number>;
              dirNegativeAt: Record<string, number>;
            };
          }>;
          upsertPodcast: (p: Podcast) => Promise<void>;
          upsertEpisodesBatch: (eps: Episode[]) => Promise<void>;
          upsertRefreshedEpisodesBatch: (eps: Episode[]) => Promise<void>;
          saveSmartSpeedSavedSeconds: (s: number) => Promise<void>;
          saveCloudBackupMeta: (m: {
            settings?: number | null;
            episodes?: number | null;
            podcasts?: number | null;
            playlists?: number | null;
          }) => Promise<void>;
          saveV4vCheckCache: (c: {
            feedCheckedAt: Record<string, number>;
            dirNegativeAt: Record<string, number>;
          }) => Promise<void>;
          addLog: (entry: {
            id: string;
            timestamp: number;
            level: 'info' | 'warn' | 'error';
            category: string;
            message: string;
          }) => Promise<void>;
        };
      };

      await dbMod.PineDatabase.loadAll();
      assert.ok(
        execSqls.some(
          (sql) =>
            sql.includes('PRAGMA journal_mode = WAL;') &&
            sql.includes('PRAGMA synchronous = NORMAL;')
        ),
        'PineDatabase must set PRAGMA synchronous = NORMAL with WAL'
      );

      const pod: Podcast = {
        id: 'pod_1',
        feedUrl: 'https://feeds.example.com/pod1.xml',
        title: 'Show One',
        author: 'Host',
        description: 'Desc',
        artworkUrl: 'https://cdn.example.com/art.jpg',
        categories: [],
        explicit: false,
        lastRefreshedAt: 1000,
        subscribedAt: 1000,
        updatedAt: 0,
        settings: { ...DEFAULT_PODCAST_SETTINGS },
      };
      const epBase = (id: string, title: string): Episode => ({
        id,
        podcastId: 'pod_1',
        guid: id,
        title,
        description: 'Episode desc',
        pubDate: 1_700_000_000_000,
        durationMs: 3600_000,
        positionMs: 0,
        mediaUrl: `https://cdn.example.com/${id}.mp3`,
        mediaType: 'audio',
        mimeType: 'audio/mpeg',
        fileSizeBytes: 50_000_000,
        explicit: false,
        isPlayed: false,
        isStarred: false,
        downloadStatus: 'not_downloaded',
        downloadProgress: 0,
        chapters: [],
        bookmarks: [],
        isArchived: false,
        updatedAt: 0,
        addedAt: 1000,
      });

      await dbMod.PineDatabase.upsertPodcast(pod);
      const eps = [epBase('ep_1', 'One'), epBase('ep_2', 'Two'), epBase('ep_3', 'Three')];
      await dbMod.PineDatabase.upsertEpisodesBatch(eps);

      // Re-running upsertRefreshedEpisodesBatch with identical metadata should skip ALL writes!
      const txBefore = exclusiveTxCount;
      const runsBefore = runSqls.length;
      await dbMod.PineDatabase.upsertRefreshedEpisodesBatch(eps);
      assert.equal(exclusiveTxCount, txBefore, 'unchanged refresh batch must not open a write tx');
      assert.equal(runSqls.length, runsBefore, 'unchanged refresh batch must issue 0 INSERT/UPDATE statements');

      // Modifying only ep_2 should write ONLY ep_2 (1 statement, not 3)
      const modified = [eps[0], { ...eps[1], title: 'Two (Updated)' }, eps[2]];
      await dbMod.PineDatabase.upsertRefreshedEpisodesBatch(modified);
      assert.equal(exclusiveTxCount, txBefore + 1);
      assert.equal(runSqls.length, runsBefore + 1);

      // addLog prunes diagnostic_logs only on every 25th insert
      const deleteCount = () =>
        runSqls.filter((s) => s.startsWith('DELETE FROM diagnostic_logs')).length;
      const delBefore = deleteCount();
      for (let i = 1; i <= 24; i++) {
        await dbMod.PineDatabase.addLog({
          id: `log_${i}`,
          timestamp: 1000 + i,
          level: 'info',
          category: 'Test',
          message: `msg ${i}`,
        });
      }
      assert.equal(deleteCount(), delBefore, 'first 24 log inserts must not trigger LIMIT 200 prune');
      await dbMod.PineDatabase.addLog({
        id: 'log_25',
        timestamp: 1025,
        level: 'info',
        category: 'Test',
        message: 'msg 25',
      });
      assert.equal(deleteCount(), delBefore + 1, '25th log insert triggers batched prune');

      // kv_store persistence for smartSpeedSavedSeconds, cloud_backup_meta, and v4v_check_cache
      await dbMod.PineDatabase.saveSmartSpeedSavedSeconds(420);
      await dbMod.PineDatabase.saveCloudBackupMeta({
        settings: 9001,
        episodes: 9002,
        podcasts: 9003,
        playlists: 9004,
      });
      await dbMod.PineDatabase.saveV4vCheckCache({
        feedCheckedAt: { pod_1: 123456 },
        dirNegativeAt: { 'https://feeds.example.com/pod1.xml': 654321 },
      });

      const hydrated = await dbMod.PineDatabase.loadAll();
      assert.equal(hydrated.smartSpeedSavedSeconds, 420);
      assert.equal(hydrated.settings.cloudBackup.episodes.lastBackedUpAt, 9002);
      assert.equal(hydrated.v4vCheckCache.feedCheckedAt.pod_1, 123456);
      assert.equal(
        hydrated.v4vCheckCache.dirNegativeAt['https://feeds.example.com/pod1.xml'],
        654321
      );
    } finally {
      sqlite.close();
    }
  });
});

describe('Battery audit: PearSyncClient suspend/resume/terminate & shared DownloadManager stall sweep', () => {
  it('PearSyncClient sends suspend/resume IPC commands and cleanly terminates the Bare worklet', async () => {
    const sent: Record<string, unknown>[] = [];
    let terminateCalls = 0;
    class FakeBareIpc extends EventEmitter {
      write(buf: Uint8Array) {
        const line = Buffer.from(buf).toString('utf8').trim();
        if (line) sent.push(JSON.parse(line) as Record<string, unknown>);
      }
      async terminate() {
        terminateCalls += 1;
        return 0;
      }
    }
    const ipc = new FakeBareIpc();

    const mod = loadRuntimeTsModule('src/engine/sync/pearSyncClient.ts', {
      'expo-bare-kit/workers/workers/pear-sync': {
        default: { start: async () => ({ ipc }) },
      },
      'suffix:downloads/downloadManager': {
        getPearStoragePath: () => '/tmp/pear-test',
      },
    }) as {
      pearSyncClient: {
        start: (p: {
          syncKey: string;
          deviceId: string;
          snapshot: PearSyncSnapshot;
        }) => Promise<boolean>;
        suspend: () => void;
        resume: () => void;
        terminate: () => Promise<void>;
        isSessionActive: () => boolean;
        isSuspended: () => boolean;
      };
    };

    const snap: PearSyncSnapshot = {
      version: 1,
      deviceId: 'dev_1',
      generatedAt: 1000,
      subscriptions: {},
      episodes: {},
      playlists: {},
    };

    const started = await mod.pearSyncClient.start({
      syncKey: 'sync-key-123',
      deviceId: 'dev_1',
      snapshot: snap,
    });
    assert.equal(started, true);
    assert.equal(mod.pearSyncClient.isSessionActive(), true);
    assert.equal(mod.pearSyncClient.isSuspended(), false);

    mod.pearSyncClient.suspend();
    assert.equal(mod.pearSyncClient.isSuspended(), true);
    mod.pearSyncClient.suspend(); // duplicate suspend is a no-op
    assert.equal(sent.filter((m) => m.type === 'suspend').length, 1);

    mod.pearSyncClient.resume();
    assert.equal(mod.pearSyncClient.isSuspended(), false);
    assert.equal(sent.filter((m) => m.type === 'resume').length, 1);

    await mod.pearSyncClient.terminate();
    assert.equal(mod.pearSyncClient.isSessionActive(), false);
    assert.equal(terminateCalls, 1);
    assert.ok(sent.some((m) => m.type === 'stop'));
  });

  it('DeepSeek H1 & GLM L-2: PearSyncClient re-asserts active session on searching/connected and clears stale rxBytes on stop/start', async () => {
    const sent: Record<string, unknown>[] = [];
    const statuses: string[] = [];
    class FakeBareIpc extends EventEmitter {
      write(buf: Uint8Array) {
        const line = Buffer.from(buf).toString('utf8').trim();
        if (line) sent.push(JSON.parse(line) as Record<string, unknown>);
      }
    }
    const ipc = new FakeBareIpc();

    const mod = loadRuntimeTsModule('src/engine/sync/pearSyncClient.ts', {
      'expo-bare-kit/workers/workers/pear-sync': {
        default: { start: async () => ({ ipc }) },
      },
      'suffix:downloads/downloadManager': {
        getPearStoragePath: () => '/tmp/pear-test',
      },
    }) as {
      pearSyncClient: {
        setListeners: (e: {
          onStatus: (s: string, peers: number) => void;
          onRemoteSnapshot: () => void;
        }) => void;
        start: (p: {
          syncKey: string;
          deviceId: string;
          snapshot: PearSyncSnapshot;
        }) => Promise<boolean>;
        stop: () => void;
        suspend: () => void;
        isSessionActive: () => boolean;
        getState: () => { status: string; peerCount: number };
      };
    };

    mod.pearSyncClient.setListeners({
      onStatus: (s) => statuses.push(s),
      onRemoteSnapshot: () => {},
    });

    const snap: PearSyncSnapshot = {
      version: 1,
      deviceId: 'dev_1',
      generatedAt: 1000,
      subscriptions: {},
      episodes: {},
      playlists: {},
    };

    await mod.pearSyncClient.start({ syncKey: 'k1', deviceId: 'dev_1', snapshot: snap });
    // Even if a transient disconnected status arrives, a subsequent searching/connected frame re-asserts session active
    ipc.emit('data', Buffer.from(`${JSON.stringify({ type: 'status', status: 'disconnected', peerCount: 0 })}\n`));
    assert.equal(mod.pearSyncClient.isSessionActive(), false);
    ipc.emit('data', Buffer.from(`${JSON.stringify({ type: 'status', status: 'searching', peerCount: 0 })}\n`));
    assert.equal(mod.pearSyncClient.isSessionActive(), true);
    mod.pearSyncClient.suspend();
    assert.equal(sent.filter((m) => m.type === 'suspend').length, 1);

    // Emit a truncated partial JSON chunk, then explicitly stop()
    ipc.emit('data', Buffer.from('{"type":"status","status":"con'));
    mod.pearSyncClient.stop();
    assert.equal(mod.pearSyncClient.isSessionActive(), false);

    // Stale in-flight searching frame while explicitly stopped must NOT revive session or status
    ipc.emit('data', Buffer.from(`${JSON.stringify({ type: 'status', status: 'searching', peerCount: 0 })}\n`));
    assert.equal(mod.pearSyncClient.isSessionActive(), false);
    assert.equal(mod.pearSyncClient.getState().status, 'disconnected');

    // Restarting after stop() must cleanly parse the very first frame (rxBytes was cleared)
    await mod.pearSyncClient.start({ syncKey: 'k1', deviceId: 'dev_1', snapshot: snap });
    ipc.emit('data', Buffer.from(`${JSON.stringify({ type: 'status', status: 'connected', peerCount: 2 })}\n`));
    assert.equal(mod.pearSyncClient.isSessionActive(), true);
    assert.equal(mod.pearSyncClient.getState().status, 'connected');
    assert.equal(mod.pearSyncClient.getState().peerCount, 2);
  });

  it('Carbon #4, DeepSeek L2, GLM L-3: usePineStore preserves live Pear positions, guards local switch re-entrancy, and resets chapter sleep state', () => {
    const repoRoot = path.resolve(__dirname, '../../..');
    const storeSrc = fs.readFileSync(path.join(repoRoot, 'src/store/usePineStore.ts'), 'utf8');

    // GLM L-3: setSleepTimer resets both chapterSleepArmed and lastChapterIdxForSleep
    const sleepTimerStart = storeSrc.indexOf('setSleepTimer: (mode) => {');
    assert.ok(sleepTimerStart !== -1, 'setSleepTimer must exist in usePineStore.ts');
    const sleepTimerSlice = storeSrc.slice(sleepTimerStart, sleepTimerStart + 700);
    assert.ok(sleepTimerSlice.includes('chapterSleepArmed = false;'), 'setSleepTimer resets chapterSleepArmed');
    assert.ok(
      sleepTimerSlice.includes('lastChapterIdxForSleep = -1;'),
      'setSleepTimer resets lastChapterIdxForSleep'
    );

    // DeepSeek L2: trySwitchCurrentToLocalFile guards re-entrant loadAndPlay calls with localSwitchInFlight
    const switchStart = storeSrc.indexOf('const trySwitchCurrentToLocalFile = async');
    assert.ok(switchStart !== -1, 'trySwitchCurrentToLocalFile must exist');
    const switchSlice = storeSrc.slice(switchStart, switchStart + 3500);
    assert.ok(switchSlice.includes("if (localSwitchInFlight) return 'fallback';"));
    assert.ok(switchSlice.includes('localSwitchInFlight = true;'));
    assert.ok(switchSlice.includes('localSwitchInFlight = false;'));

    // Carbon #4: createPearSyncGroup, joinPearSyncGroup, and triggerPearSyncNow build snapshots with live position
    for (const actionName of [
      'createPearSyncGroup: async',
      'joinPearSyncGroup: async',
      'triggerPearSyncNow: async',
    ]) {
      const idx = storeSrc.indexOf(actionName);
      assert.ok(idx !== -1, `${actionName} must exist`);
      const slice = storeSrc.slice(idx, idx + 800);
      assert.ok(
        slice.includes('episodes: episodesWithLivePosition()'),
        `${actionName} must pass episodesWithLivePosition() into buildLocalPearSnapshot`
      );
    }
  });

  it('downloadManager stall watchdog shares one 30s interval, avoids per-chunk setTimeout churn, and stops when idle', (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
    let timeoutCalls = 0;
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      timeoutCalls += 1;
      return origSetTimeout(...args);
    }) as typeof setTimeout;

    try {
      const dm = loadRuntimeTsModule('src/engine/downloads/downloadManager.ts', {
        'expo-file-system': {
          Directory: class {},
          File: class {},
          DownloadTask: class {},
          Paths: { document: 'file:///tmp', cache: 'file:///tmp' },
        },
        'expo-network': {
          getNetworkStateAsync: async () => ({ isConnected: true, isInternetReachable: true }),
          addNetworkStateListener: () => ({ remove: () => {} }),
        },
        'expo-sharing': { isAvailableAsync: async () => false, shareAsync: async () => {} },
      }) as {
        createStallWatchdog: (onStall: () => void) => {
          kick: () => void;
          stop: () => void;
          isStalled: () => boolean;
        };
        getActiveStallWatchdogCount: () => number;
      };

      let stalledA = 0;
      let stalledB = 0;
      const wA = dm.createStallWatchdog(() => {
        stalledA += 1;
      });
      const wB = dm.createStallWatchdog(() => {
        stalledB += 1;
      });

      wA.kick();
      wB.kick();
      assert.equal(dm.getActiveStallWatchdogCount(), 2);

      // 100 rapid chunk kicks must allocate ZERO setTimeout timers!
      for (let i = 0; i < 100; i++) {
        wA.kick();
        wB.kick();
      }
      assert.equal(timeoutCalls, 0);

      // Keep wA alive while wB goes silent for 180s
      for (let step = 0; step < 5; step++) {
        t.mock.timers.tick(30_000);
        wA.kick();
      }
      assert.equal(stalledA, 0);
      assert.equal(stalledB, 0);

      t.mock.timers.tick(30_000); // 180s elapsed for wB
      assert.equal(stalledA, 0);
      assert.equal(stalledB, 1);
      assert.equal(wB.isStalled(), true);
      assert.equal(dm.getActiveStallWatchdogCount(), 1);

      wA.stop();
      assert.equal(dm.getActiveStallWatchdogCount(), 0);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });
});

describe('Store wiring: moved shows and saved show identities', () => {
  const repoRoot = path.resolve(__dirname, '../../..');
  const storeSrc = fs.readFileSync(path.join(repoRoot, 'src/store/usePineStore.ts'), 'utf8');
  const sliceFrom = (marker: string, length: number) => {
    const start = storeSrc.indexOf(marker);
    assert.ok(start !== -1, `${marker} must exist in usePineStore.ts`);
    return storeSrc.slice(start, start + length);
  };

  it('subscribeToFeed reads the database and memory, and refuses before it writes a new show', () => {
    const helper = sliceFrom('const movedShowHoldingId = async', 500);
    assert.ok(helper.includes('await PineDatabase.loadPodcastFeedUrl(podcastId)'), 'it reads SQLite by the id');
    // A feed move updates memory before its queued database write runs, so memory comes first.
    assert.ok(helper.includes('[liveFeedUrl, savedFeedUrl].find('));
    assert.ok(helper.includes('isReusedFeedAddress(url, feedUrl)'));
    const work = sliceFrom('subscribeToFeed: async', 6500);
    const fetch = work.indexOf('await fetchAndParseFeed(cleanUrl');
    // The id the parse will derive, so the refusal names the moved show's id too.
    assert.ok(work.includes("const expectedId = stableId('pod', normalizeFeedUrl(cleanUrl));"));
    const before = work.indexOf('const heldBeforeFetch = await movedShowHoldingId(expectedId, cleanUrl);');
    assert.ok(before !== -1 && before < fetch, 'a dead or offline old address is refused before any request');
    const refuse = work.indexOf('if (heldBeforeFetch) throw reusedFeedAddressError(heldBeforeFetch, expectedId);');
    assert.ok(refuse > before && refuse < fetch);
    const after = work.indexOf('const movedShowFeedUrl = await movedShowHoldingId(podcast.id, podcast.feedUrl);');
    assert.ok(after > fetch, 'checked again: a refresh can move a show while the request runs');
    assert.ok(work.indexOf('if (movedShowFeedUrl) throw reusedFeedAddressError(movedShowFeedUrl, podcast.id);') > after);
    for (const write of ['SecureSecrets.setPodcastPassword(podcast.id', 'PineDatabase.upsertPodcast(podcast)']) {
      assert.ok(work.indexOf(write) > after, `${write} comes after the check`);
    }
    assert.ok(!work.includes('existingPodcastId'), 'a new subscription keeps the derived id');
  });

  it('the id checked before the fetch is the one the parse derives', () => {
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>Show</title>
      <item><guid>1</guid><title>One</title><enclosure url="https://cdn.example.com/1.mp3" type="audio/mpeg" /></item>
      </channel></rss>`;
    for (const url of ['https://feeds.example.com/old.xml', 'HTTPS://Feeds.Example.com/Old.xml/', 'http://feeds.example.com/a?b=1']) {
      assert.equal(parsePodcastFeedXml(xml, url).podcast.id, stableId('pod', normalizeFeedUrl(url)), url);
    }
  });

  it('both restores skip a refused show without writing its record, and count it', () => {
    for (const marker of ['restoreFromCloudBackupSnapshot: async', 'importFullBackupJson: async']) {
      const restore = sliceFrom(marker, 12000);
      const skip = restore.indexOf('if (isReusedFeedAddressError(error)) {');
      assert.ok(skip !== -1, `${marker} matches the refusal`);
      assert.ok(skip < restore.indexOf('const fallbackPod: Podcast'), 'before the offline fallback');
      assert.ok(restore.slice(skip, skip + 200).includes('podcastsSkipped++;'));
      // The JSON restore passes the id the file listed, never one normalization filled in.
      const backupId = marker.startsWith('import') ? 'listedId' : 'pod.id';
      const target = `skippedShows.set(cleanUrl, skippedShowStatesTarget(${backupId}, error, backupFeedUrls));`;
      assert.ok(restore.slice(skip, skip + 400).includes(target), `${marker} picks the moved show by ${backupId}`);
      if (backupId === 'listedId') assert.ok(restore.includes('const listedId = backup.listedPodcastIds[index];'));
      const read = restore.indexOf('const backupFeedUrls = feedUrlsOfRestoredShows(');
      assert.ok(read !== -1 && read < skip, `${marker} reads the backup's feeds once`);
      assert.ok(restore.includes('podcastsSkipped, playlistsRestored'), 'the summary returns the count');
      // Its episode states go to the moved show, or are dropped.
      assert.ok(/applyRestoredEpisodeStates\([^)]*, skippedShows\)/.test(restore), `${marker} passes the skipped shows`);
    }
    const apply = sliceFrom('const applyRestoredEpisodeStates = async', 900);
    assert.ok(apply.includes('statesOfSkippedShows(normalizeRestoredStates(rawStates), skippedShows)'));
  });

  it('a gPodder add refused for a reused address is dropped, not retried, and logged without its URL', () => {
    const adds = sliceFrom('const applyGPodderRemoteAdds = async', 2200);
    const refusal = adds.indexOf('if (isReusedFeedAddressError(error)) refused++;');
    assert.ok(refusal !== -1);
    assert.ok(adds.slice(refusal, refusal + 120).includes('else failed.push(url);'), 'only other failures stay pending');
    const log = adds.slice(adds.indexOf('if (refused > 0)'), adds.indexOf('return added;'));
    assert.ok(log.includes('recordLog('));
    assert.ok(!log.includes('url'), 'the log names no feed');
  });

  it('a recovered identity read saves the merged map when this session changed it', () => {
    const install = sliceFrom('const installSavedIdentities = ', 1400);
    assert.ok(install.includes('forgotten: pendingIdentityForgets'));
    assert.ok(install.includes('identitiesAfterFeedMove(ids, move.podcastId, move.oldFeedUrl)'));
    assert.ok(install.includes('if (sessionChanged) saveDirectoryIdentities()'));
    assert.ok(install.includes('exceedsStoredIdentityLimit(saved)'), 'an oversized map is logged');
  });

  it('a followed feed move drops the old address from the show\'s saved aliases', () => {
    const adopt = sliceFrom('const adoptMovedFeedUrl = async', 1200);
    assert.ok(adopt.indexOf('forgetOldFeedAddress(podcastId, podcast.feedUrl);') > adopt.indexOf('patchPodcastFeedUrl'));
  });
});

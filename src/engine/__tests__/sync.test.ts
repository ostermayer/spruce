import { DEFAULT_SMART_RULES } from '../playlists/smartPlaylistEngine';
import { promotionPlaylistRevisions } from '../library/hiddenShows';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expoSqliteOver, type SqlParam } from './sqliteFixture';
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
  buildGPodderStateAction,
  buildPlayedStateActions,
  createSingleFlight,
  gpodderAddSubscribedAt,
  GPodderRemoteEpisodeAction,
  parseGPodderPendingAdds,
  parseGPodderTimestamp,
  parsePineBackup,
  performGPodderSync,
  planAnchoredRemoteAdds,
  planRemoteAdds,
  pruneAcknowledgedActions,
  selectLatestStateActions,
  serializeGPodderPendingAdds,
  serializePineBackup,
  summarizePineBackup,
  toGPodderPayload,
  withBacklogAnchors,
} from '../sync/gpodderSync';
import {
  bindGPodderSecret,
  resolveGPodderCredential,
  unlockGPodderSecret,
} from '../sync/gpodderCredentials';
import {
  buildLocalPearSnapshot,
  membershipSubscribedAt,
  mergeBookmarks,
  mergePearSnapshots,
  PearSyncSnapshot,
} from '../sync/pearSyncModel';
import {
  anchoredSubscribeTimes,
  buildBacklogIndex,
  countsAsUnplayed,
} from '../library/backlog';
import { MAX_TIME_AHEAD_MS, normalizeBackupPodcast, restoredPeerSubscribedAt } from '../sync/backupValidation';
import { refreshedFeedFields } from '../parser/refreshedEpisode';
import { findEpisodeVideoSources } from '../playback/videoSources';
import {
  boundedLearnedTime,
  isMembershipNotSaved,
  learnedMembershipTime,
  raiseMembershipRowFirst,
  refreshNewEpisodeEffects,
  restoredArtworkPatch,
  refreshValidators,
  restoredShowAnchors,
  withLiveShowSettings,
  withPeerSubscribedAt,
} from '../library/libraryEdits';
import {
  applyPearEpisodeStates,
  isMergeWinnerApplicable,
  shouldReseekLoadedPlayer,
} from '../sync/pearApply';
import {
  planHiddenShowRemoval,
  planUnsubscribe,
  pruneDownloadMaps,
  reorderPlaylistsByIds,
  withLivePlaybackPosition,
  withUnsubscribeTombstone,
} from '../sync/libraryState';
import {
  applyRestoredState,
  movePendingStatesToFeed,
  normalizeRestoredStates,
  partitionEpisodeStates,
  pendingRestoreStates,
  pendingFromGPodderActions,
  pendingFromRestoreStates,
  prunePendingStates,
  resolvePendingStates,
  MAX_PENDING_GPODDER_ROWS,
  PENDING_GPODDER_MAX_AGE_MS,
  PENDING_RESTORE_MAX_AGE_MS,
  PendingEpisodeState,
  feedUrlsOfRestoredShows,
  skippedShowStatesTarget,
  statesOfSkippedShows,
} from '../sync/pendingEpisodeStates';
import { IMPORTED_MEDIA_FEED_URL, normalizeFeedUrl, stableId } from '../utils/formatters';
import {
  buildCloudBackupSnapshot,
  CLOUD_BACKUP_READ_ORDER,
  parseCloudBackupSnapshot,
  pickFirstValidSnapshot,
  serializeCloudBackupSnapshot,
  shouldAdoptRestoredCreditKey,
} from '../storage/cloudBackupModel';
import { computeEpisodeKey, computePrivateEpisodeKey } from '../notes/notesModel';
import { buildRestoredEpisode } from '../notes/archiveRestore';
import {
  deriveFallbackGuid,
  fetchAndParseFeed,
  fetchTextWithDeadline,
  parsePodcastFeedXml,
} from '../parser/feedParser';
import {
  selectEpisodesForAutoDownload,
  selectInitialSubscribeDownloads,
} from '../downloads/retentionRules';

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

  it('E01: an episode touched only by queuing is not in the Pear snapshot', () => {
    const snap = snapshot('dev_b', {
      podcasts: [makePodcast()],
      episodes: [makeEpisode({ listenerTouchedAt: T0 + 5 })],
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

  it('E05: a raised re-subscribe time is sent as both subscribe time and revision', () => {
    const raised = makePodcast({ subscribedAt: T0, peerSubscribedAt: T0 + 500, updatedAt: T0 + 10 });
    assert.equal(membershipSubscribedAt(raised), T0 + 500);
    const sub = snapshot('dev_a', { podcasts: [raised] }).subscriptions[FEED];
    assert.equal(sub.subscribedAt, T0 + 500);
    assert.equal(sub.updatedAt, T0 + 500);
    assert.equal(sub.settingsUpdatedAt, T0 + 10);
    // Once raised, the same peer snapshot raises nothing again.
    const again = mergePearSnapshots(
      snapshot('dev_a', { podcasts: [raised] }),
      snapshot('dev_b', { podcasts: [makePodcast({ subscribedAt: T0 + 500 })] })
    );
    assert.deepEqual(again.subscribedAtToRaise, []);
  });

  it('E05: a tombstone dated between the two subscribe times does not unsubscribe', () => {
    const raised = makePodcast({ subscribedAt: T0, peerSubscribedAt: T0 + 500 });
    const merged = mergePearSnapshots(
      snapshot('dev_a', { podcasts: [raised] }),
      snapshot('dev_c', { unsubscribedFeeds: { [FEED]: T0 + 300 } })
    );
    assert.deepEqual(merged.feedsToUnsubscribe, []);
  });

  it('E05: a peer time that is not newer leaves the show as it is', () => {
    const show = makePodcast({ subscribedAt: T0 + 100 });
    assert.equal(withPeerSubscribedAt(show, T0 + 100), show);
    assert.equal(withPeerSubscribedAt(show, T0), show);
    const raised = withPeerSubscribedAt(show, T0 + 500);
    assert.equal(raised.peerSubscribedAt, T0 + 500);
    assert.equal(raised.subscribedAt, T0 + 100);
    assert.equal(withPeerSubscribedAt(raised, T0 + 400), raised);
  });

  it('E05: a peer re-subscribe leaves the "Newest only" line where it was', () => {
    const show = makePodcast();
    const episodes = [
      makeEpisode({ id: 'old', guid: 'old', pubDate: T0 - 2_000 }),
      makeEpisode({ id: 'at_subscribe', guid: 'at_subscribe', pubDate: T0 - 1_000 }),
      makeEpisode({ id: 'since', guid: 'since', pubDate: T0 + 200 }),
    ];
    const before = buildBacklogIndex([show], episodes);
    const after = buildBacklogIndex([withPeerSubscribedAt(show, T0 + 500)], episodes);
    assert.equal(before.newestAtSubscribeByPodcastId.get('pod_1')?.episodeId, 'at_subscribe');
    assert.deepEqual(after.newestAtSubscribeByPodcastId, before.newestAtSubscribeByPodcastId);
  });

  it('E05: a peer raise writes the row before memory, and the raise is pushed', () => {
    // Store wiring has no runtime test; this pins the raise and the restore paths.
    const storeSrc = fs.readFileSync(
      path.resolve(__dirname, '../../..', 'src/store/usePineStore.ts'),
      'utf8'
    );
    const between = (from: string, to: string) => {
      const start = storeSrc.indexOf(from);
      const end = storeSrc.indexOf(to, start);
      assert.ok(start !== -1 && end > start, `${from} must exist`);
      return storeSrc.slice(start, end);
    };
    const peer = between('const raisePeerSubscribedAt = async', 'const raisePeerMembership');
    assert.ok(peer.includes('if (pod && syncsAsSubscription(pod) && (await raisePeerMembership(pod.id, subscribedAt))) raised = true;'));
    assert.ok(peer.includes('if (raised) schedulePearSnapshotPush();'));
    const raise = between('const raisePeerMembership = (', 'const applyMergedSubscriptions');
    assert.ok(raise.includes('raiseMembershipRowFirst('));
    assert.ok(raise.includes('writeRow: (at) => PineDatabase.patchPodcastPeerSubscribedAt(podcastId, at),'));
    // Both restores pass the backup's membership time, and the cloud fallback keeps it.
    assert.equal(storeSrc.split('remotePeerSubscribedAt: anchors.remotePeerSubscribedAt,').length - 1, 2);
    assert.equal(storeSrc.split(' peerSubscribedAt: anchors.remotePeerSubscribedAt,').length - 1, 1);
    const fromPeer = between('const subscribeFromPeer = async', 'const applyPeerSettings');
    assert.ok(fromPeer.includes('remoteSubscribedAt: sub.subscribedAt || undefined,'));
  });

  it('a failed membership write leaves memory as it was, and a retry raises both', async () => {
    const show = makePodcast({ subscribedAt: 100 });
    let live = show;
    let row = 100;
    const io = (fail: boolean) => ({
      writeRow: async (at: number) => {
        if (fail) throw new Error('disk full');
        row = Math.max(row, at);
      },
      applyLive: (at: number) => {
        live = withPeerSubscribedAt(live, at);
      },
    });
    await assert.rejects(
      raiseMembershipRowFirst(live, 300, T0, io(true)),
      (error) => isMembershipNotSaved(error)
    );
    assert.equal(membershipSubscribedAt(live), 100);
    assert.equal(row, 100);
    assert.equal(await raiseMembershipRowFirst(live, 300, T0, io(false)), true);
    assert.equal(membershipSubscribedAt(live), 300);
    assert.equal(row, 300);
    assert.equal(live.subscribedAt, 100, 'the backlog line stays');
    // Nothing to raise: no write at all.
    assert.equal(await raiseMembershipRowFirst(live, 200, T0, io(true)), false);
    assert.equal(isMembershipNotSaved(new Error('other')), false);
    // A restore onto a show already here does not count it, logs, and leaves it as it was.
    const storeSrc = fs.readFileSync(
      path.resolve(__dirname, '../../..', 'src/store/usePineStore.ts'),
      'utf8'
    );
    const skips = storeSrc.split('if (isMembershipNotSaved(error)) {').slice(1);
    assert.equal(skips.length, 2);
    for (const skip of skips) {
      const branch = skip.slice(0, skip.indexOf('}'));
      assert.ok(branch.includes('MEMBERSHIP_NOT_RESTORED_LOG'));
      assert.ok(/\b(return|continue);/.test(branch));
      assert.equal(branch.includes('podcastsRestored++'), false);
    }
  });

  it('a restore\'s artwork write keeps a mark cleared and a membership raised meanwhile', () => {
    const marked = makePodcast({ subscribedAt: 100, artworkUrl: '', awaitingFirstEpisodes: true });
    const artwork = restoredArtworkPatch(marked, 'https://art.example/a.jpg', T0);
    assert.deepEqual(artwork, { artworkUrl: 'https://art.example/a.jpg', artworkUpdatedAt: T0 });
    // While the write runs, a refresh clears the mark and a peer raises the membership.
    const live = withPeerSubscribedAt({ ...marked, awaitingFirstEpisodes: undefined }, 300);
    const after = { ...live, ...artwork };
    assert.equal(after.awaitingFirstEpisodes, undefined);
    assert.equal(membershipSubscribedAt(after), 300);
    assert.equal(after.artworkUrl, 'https://art.example/a.jpg');
    // The live record decides: a show that has artwork, or no fallback, gets no write.
    assert.equal(restoredArtworkPatch({ ...live, artworkUrl: 'https://x/a.jpg' }, 'https://y', T0), undefined);
    assert.equal(restoredArtworkPatch(live, '', T0), undefined);
    assert.equal(restoredArtworkPatch(undefined, 'https://y', T0), undefined);
    // The store writes only the two columns and spreads the patch over the live record.
    const storeSrc = fs.readFileSync(
      path.resolve(__dirname, '../../..', 'src/store/usePineStore.ts'),
      'utf8'
    );
    const branch = storeSrc.slice(
      storeSrc.indexOf('subscribeToFeed: async'),
      storeSrc.indexOf('const inFlight = inFlightSubscribeByUrl.get(cleanUrl);')
    );
    assert.ok(branch.includes('get().podcasts.find((p) => p.id === existing.id),'));
    assert.ok(branch.includes('await PineDatabase.patchPodcastArtwork(existing.id, artworkUrl, artworkUpdatedAt);'));
    assert.equal(branch.includes('upsertPodcast('), false);
  });

  it('a show already here takes the later learned time as membership; its line stays', async () => {
    const [t1, t3] = [T0 - 30_000, T0 - 10_000];
    const raise = async (learnedAt: number | undefined) => {
      let live = makePodcast({ subscribedAt: t1 });
      const raised = await raiseMembershipRowFirst(live, learnedAt, T0, {
        writeRow: async () => {},
        applyLive: (at) => {
          live = withPeerSubscribedAt(live, at);
        },
      });
      return { raised, live };
    };
    // A restore of a backup from before v7: a subscribe time T3 and no membership time.
    const restore = await raise(learnedMembershipTime(t3, undefined, T0));
    assert.equal(restore.raised, true);
    assert.equal(membershipSubscribedAt(restore.live), t3);
    assert.equal(restore.live.subscribedAt, t1, 'the backlog line stays');
    // A v7 backup's line T1 with membership T3, and a peer's subscribe time T3, agree.
    assert.equal(learnedMembershipTime(t1, t3, T0), t3);
    assert.equal(learnedMembershipTime(t3, undefined, T0), t3);
    // Invalid times give none, so nothing is raised; a far-future time counts as a day ahead.
    for (const bad of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(learnedMembershipTime(bad, bad, T0), undefined);
      assert.equal((await raise(learnedMembershipTime(bad, bad, T0))).raised, false);
    }
    assert.equal(learnedMembershipTime(T0 + 365 * MAX_TIME_AHEAD_MS, undefined, T0), T0 + MAX_TIME_AHEAD_MS);
    // A time not later than the membership raises nothing.
    assert.equal((await raise(learnedMembershipTime(t1 - 1, undefined, T0))).raised, false);
    // Both callers reach the existing-show branch with their subscribe time.
    const storeSrc = fs.readFileSync(
      path.resolve(__dirname, '../../..', 'src/store/usePineStore.ts'),
      'utf8'
    );
    assert.ok(storeSrc.includes('remoteSubscribedAt: sub.subscribedAt || undefined,'));
    const branch = storeSrc.slice(
      storeSrc.indexOf('subscribeToFeed: async'),
      storeSrc.indexOf('const inFlight = inFlightSubscribeByUrl.get(cleanUrl);')
    );
    assert.ok(branch.includes('options?.remoteSubscribedAt,\n          options?.remotePeerSubscribedAt,'));
  });

  it('a restore onto a show already here raises its membership, after the artwork write', () => {
    const storeSrc = fs.readFileSync(
      path.resolve(__dirname, '../../..', 'src/store/usePineStore.ts'),
      'utf8'
    );
    const branch = storeSrc.slice(
      storeSrc.indexOf('subscribeToFeed: async'),
      storeSrc.indexOf('const inFlight = inFlightSubscribeByUrl.get(cleanUrl);')
    );
    const artwork = branch.indexOf('(p.id === existing.id ? { ...p, ...artwork } : p)');
    const raise = branch.indexOf('if (await raisePeerMembership(existing.id, learnedAt)) {');
    const refresh = branch.indexOf('await get().refreshPodcast(existing.id, true);');
    assert.ok(artwork !== -1 && raise > artwork && refresh > raise);
    // Both restore paths reach this branch with the backup's membership time.
    assert.equal(storeSrc.split('remotePeerSubscribedAt: anchors.remotePeerSubscribedAt,').length - 1, 2);
    // The raise moves membership only: the backlog line stays.
    const here = makePodcast({ subscribedAt: T0 - 5_000 });
    const raised = withPeerSubscribedAt(here, boundedLearnedTime(T0 + 300, T0));
    assert.equal(raised.subscribedAt, T0 - 5_000);
    assert.equal(membershipSubscribedAt(raised), T0 + 300);
  });

  it('a new show stores its membership time, and a Pear unsubscribe reads it live', () => {
    const storeSrc = fs.readFileSync(
      path.resolve(__dirname, '../../..', 'src/store/usePineStore.ts'),
      'utf8'
    );
    const work = storeSrc.slice(storeSrc.indexOf('const work = (async () => {'));
    const insert = work.indexOf('await PineDatabase.commitSubscription(');
    assert.ok(insert > work.indexOf('podcast.peerSubscribedAt = restoredMembership'));
    // A Pear unsubscribe compares the live membership with no await before the removal.
    const unsub = storeSrc.slice(storeSrc.indexOf('unsubscribeFromPodcast: async'));
    const guard = unsub.indexOf('membershipSubscribedAt(podcast) > remoteDeletedAt');
    const removal = unsub.indexOf('removePodcastFromLibrary(podcast');
    assert.ok(guard !== -1 && guard < removal);
    assert.equal(unsub.slice(guard, removal).includes('await '), false);
  });

  it('a learned time is bounded: past tomorrow is clamped, and none or 0 means no raise', () => {
    const DAY = MAX_TIME_AHEAD_MS;
    assert.equal(boundedLearnedTime(T0 + 10 * DAY, T0), T0 + DAY);
    assert.equal(boundedLearnedTime(T0 - 5, T0), T0 - 5);
    for (const bad of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(boundedLearnedTime(bad, T0), 0);
    }
  });

  it('E05: a feed refresh keeps a peer re-subscribe made while it ran', () => {
    const refreshed = makePodcast({ title: 'Refreshed' });
    const live = withPeerSubscribedAt(makePodcast(), T0 + 500);
    assert.equal(withLiveShowSettings(refreshed, live).peerSubscribedAt, T0 + 500);
    const unchanged = { ...live, title: 'Refreshed' };
    assert.equal(withLiveShowSettings(unchanged, live), unchanged);
  });

  it('feed video buffering protects a live sync position without treating paused audio as playing', () => {
    const prev = makeEpisode({ positionMs: 1000 });
    const next = makeEpisode({ positionMs: 9000 });
    const pb = { currentEpisodeId: prev.id, isPlaying: false, isBuffering: true,
      activeMediaType: 'video' as const, durationMs: 20_000, positionMs: 5000 };
    assert.equal(shouldReseekLoadedPlayer(prev, next, pb), false);
    assert.equal(withLivePlaybackPosition([prev], pb, T0)[0].positionMs, 5000);
    const audio = { ...pb, activeMediaType: 'audio' as const };
    assert.equal(shouldReseekLoadedPlayer(prev, next, audio), true);
    assert.equal(withLivePlaybackPosition([prev], audio, T0)[0].positionMs, 1000);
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

describe('Restored copies in gPodder and Nextcloud', () => {
  function restored(privateFeed: boolean) {
    const podcast = makePodcast({ feedUrl: privateFeed ? FEED + '?token=example' : FEED });
    const { guid, mediaUrl } = makeEpisode();
    const episodeKey = privateFeed
      ? computePrivateEpisodeKey({ sourceUrl: podcast.feedUrl, guid, mediaUrl }).episodeKey
      : computeEpisodeKey({ feedUrl: podcast.feedUrl, guid, mediaUrl });
    const episode = buildRestoredEpisode({
      item: { episodeKey, bytes: 100, archivedAtMs: T0, monthlyCostMicros: 1, isShared: false, status: 'active' },
      podcastId: podcast.id,
      file: { localFileUri: 'file:///archive-transfer_' + episodeKey + '_1.mp3', fileSizeBytes: 100 },
      description: '',
      nowMs: T0,
    });
    return { podcast, episode: { ...episode, positionMs: 42_000 } };
  }

  for (const privateFeed of [false, true]) {
    it('skips every action and bulk mark for a restored ' + (privateFeed ? 'private' : 'public') + ' episode', () => {
      const { podcast, episode } = restored(privateFeed);
      for (const action of ['play', 'new', 'download', 'delete'] as const) {
        assert.equal(buildGPodderStateAction({ podcast, episode, action, id: 'a', nowMs: T0 }), null);
      }
      const pods = new Map([[podcast.id, podcast]]);
      for (const played of [false, true]) {
        assert.deepEqual(buildPlayedStateActions([episode, makeEpisode()], pods, played, T0),
          buildPlayedStateActions([makeEpisode()], pods, played, T0));
      }
      assert.equal(episode.positionMs, 42_000);
    });
  }

  it('ignores restored actions before matching by URL or parking a pending state', () => {
    const { episode } = restored(false);
    const copy = remoteAction({ guid: episode.guid });
    const fileOnly = remoteAction({ guid: undefined, episode: episode.mediaUrl });
    const normal = remoteAction({ guid: 'other', episode: 'https://cdn.example.com/other.mp3' });
    const pulled = [copy, normal, fileOnly];
    assert.deepEqual(applyRemoteActions([makeEpisode(), episode], pulled, actionCtx),
      { changed: [], unmatched: [normal] });
    assert.deepEqual(pendingFromGPodderActions(pulled, [], T0).map(row => row.action), [normal]);
  });

  const first: SyncEpisodeAction = {
    id: 'first', podcastUrl: FEED, episodeUrl: 'https://cdn.example.com/1.mp3', guid: 'g1',
    timestamp: '2027-01-15T08:00:00', action: 'play', started: 0, position: 5, total: 42, synced: false,
  };
  const last = { ...first, id: 'last', episodeUrl: 'https://cdn.example.com/2.mp3', guid: 'g2' };
  const { episode, podcast } = restored(true);
  const legacy = { ...first, id: episode.id, podcastUrl: podcast.feedUrl, episodeUrl: episode.mediaUrl, guid: episode.guid };

  it('keeps publisher GUIDs that share only the Archive prefix in both directions', () => {
    for (const guid of ['archived-copy:42', 'archived-copy:' + 'a'.repeat(63), 'archived-copy:' + 'g'.repeat(64)]) {
      const ep = makeEpisode({ guid });
      const action = buildGPodderStateAction({ episode: ep, podcast: makePodcast(), action: 'play', id: 'a', nowMs: T0 });
      assert.equal(action?.guid, guid);
      assert.equal(toGPodderPayload({ ...first, guid }, 'd')?.guid, guid);
      const pulled = remoteAction({ guid });
      assert.deepEqual(applyRemoteActions([], [pulled], actionCtx).unmatched, [pulled]);
      assert.deepEqual(pendingFromGPodderActions([pulled], [], T0).map(row => row.action), [pulled]);
    }
    assert.equal(toGPodderPayload({ ...first, guid: 'archived-copy:' + 'A'.repeat(64) }, 'd'), null);
  });

  it('refuses to serialize a restored GUID or a local enclosure on its own', () => {
    assert.equal(toGPodderPayload({ ...first, guid: episode.guid }, 'd'), null);
    assert.equal(toGPodderPayload({ ...legacy, guid: undefined }, 'd'), null);
  });

  it('keeps a transiently failed neighbor queued when a rejected batch retries individually', async (t) => {
    const statuses = [422, 200, 503];
    const posts: string[][] = [];
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      if (init.method === 'POST') {
        posts.push(JSON.parse(String(init.body)).map((row: { guid: string }) => row.guid));
        return new Response('{}', { status: statuses.shift() });
      }
      return new Response(JSON.stringify({ actions: [], timestamp: 1 }));
    });
    const config = { ...DEFAULT_GLOBAL_SETTINGS.gpodder, enabled: true, username: 'u', deviceId: 'd' };
    const queue = [first, legacy, last];
    const result = await performGPodderSync(config, 'pw', [], [], queue);
    assert.deepEqual(posts, [['g1', 'g2'], ['g1'], ['g2']]);
    assert.deepEqual(pruneAcknowledgedActions(queue, result.actionsUploaded), [last]);
  });

  for (const serverType of ['gpodder', 'nextcloud'] as const) {
    it(serverType + ' settles legacy rows locally and preserves both neighboring payloads', async (t) => {
      const posts: unknown[] = [];
      t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
        if (init.method === 'POST') posts.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ actions: [], timestamp: 1 }));
      });
      const config = { ...DEFAULT_GLOBAL_SETTINGS.gpodder, serverType, enabled: true, username: 'u', deviceId: 'd' };
      const queue = [first, legacy, last];
      const result = await performGPodderSync(config, 'pw', [], [], queue);
      const expected = {
        podcast: FEED, episode: first.episodeUrl, guid: 'g1', device: 'd', action: 'play',
        timestamp: '2027-01-15T08:00:00', started: 0, position: 5, total: 42,
      };
      assert.deepEqual(posts, [[expected, { ...expected, episode: last.episodeUrl, guid: 'g2' }]]);
      const newer = { ...last, position: 17 };
      assert.deepEqual(pruneAcknowledgedActions([...queue, newer], result.actionsUploaded), [newer]);
      const only = await performGPodderSync(config, 'pw', [], [], [legacy]);
      assert.deepEqual(only.actionsUploaded, [legacy]);
      assert.equal(posts.length, 1);
    });
  }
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

  it('a show added by the first gPodder pull starts its backlog now, like an import', () => {
    const first = { lastSubscriptionsTimestamp: 0, lastSyncedAt: null };
    assert.equal(gpodderAddSubscribedAt(first, T0), undefined);
    assert.equal(gpodderAddSubscribedAt({ ...first, lastSyncedAt: T0 - 1_000 }, T0), undefined);
  });

  it('a show added by a later gPodder pull starts its backlog at the previous sync', () => {
    const account = { lastSubscriptionsTimestamp: 1_765_000_000, lastSyncedAt: T0 - 60_000 };
    assert.equal(gpodderAddSubscribedAt(account, T0), T0 - 60_000);
    assert.equal(gpodderAddSubscribedAt({ ...account, lastSyncedAt: T0 }, T0), T0);
  });

  it('a missing or future previous gPodder sync time starts the backlog now', () => {
    const account = { lastSubscriptionsTimestamp: 1_765_000_000, lastSyncedAt: null };
    assert.equal(gpodderAddSubscribedAt(account, T0), undefined);
    assert.equal(gpodderAddSubscribedAt({ ...account, lastSyncedAt: 0 }, T0), undefined);
    assert.equal(gpodderAddSubscribedAt({ ...account, lastSyncedAt: T0 + 1 }, T0), undefined);
    // A restored account can hold anything: only a finite time above 0 anchors.
    for (const bad of ['1765000000000', Number.NaN, -5]) {
      const restored = { ...account, lastSyncedAt: bad as unknown as number };
      assert.equal(gpodderAddSubscribedAt(restored, T0), undefined);
    }
    const feed = 'https://a.example/feed';
    const badStored = [{ feedUrl: feed, backlogAnchor: 'x' as unknown as number }];
    assert.deepEqual(withBacklogAnchors([feed], badStored, Number.NaN), [
      { feedUrl: feed, backlogAnchor: undefined },
    ]);
  });

  it('a first download picks as a fresh subscribe, whatever the anchor', () => {
    const latest3 = { ...DEFAULT_PODCAST_SETTINGS, autoDownload: 'latest_3' as const };
    const eps = [1, 2, 3, 4].map((n) =>
      makeEpisode({ id: `e${n}`, guid: `e${n}`, pubDate: T0 - 20_000 + n * 5_000 })
    );
    // The anchor makes e2 to e4 new. e3 was played elsewhere, but the action did not match.
    const anchored = makePodcast({
      ...anchoredSubscribeTimes(T0, T0 - 10_000, eps),
      settings: { ...latest3, episodesToKeep: 'all' },
    });
    const fresh = makePodcast({ settings: anchored.settings });
    const first = (show: Podcast) =>
      selectInitialSubscribeDownloads(show, eps, DEFAULT_GLOBAL_SETTINGS, T0);
    assert.deepEqual(first(anchored), first(fresh));
    assert.deepEqual(first(anchored), ['e4']);
    // The library still shows the anchored episodes as unplayed; only e1 is backlog.
    const index = buildBacklogIndex([anchored], eps);
    assert.deepEqual(
      eps.filter((ep) => countsAsUnplayed(ep, index)).map((ep) => ep.id),
      ['e2', 'e3', 'e4']
    );
    // Turning on auto-download later keeps the show's own line, as on main.
    const later = selectEpisodesForAutoDownload(anchored, eps, DEFAULT_GLOBAL_SETTINGS, undefined, {
      isInitialSubscribe: true,
    });
    assert.deepEqual(later, ['e4', 'e3', 'e2']);
  });

  it('a restore with an old subscribe time downloads as a fresh subscribe, and keeps its line', () => {
    const month = 30 * 86_400_000;
    const eps = [1, 2, 3, 4, 5].map((n) =>
      makeEpisode({ id: `r${n}`, guid: `r${n}`, pubDate: T0 - month + n * 86_400_000 })
    );
    const restored = makePodcast({
      subscribedAt: T0 - month,
      settings: { ...DEFAULT_PODCAST_SETTINGS, autoDownload: 'latest_5', episodesToKeep: 'all' },
    });
    assert.deepEqual(selectInitialSubscribeDownloads(restored, eps, DEFAULT_GLOBAL_SETTINGS, T0), [
      'r5',
    ]);
    const index = buildBacklogIndex([restored], eps);
    assert.equal(eps.filter((ep) => countsAsUnplayed(ep, index)).length, 5);
  });

  it("a show's first stored episodes download as a fresh subscribe, whatever path made the row", () => {
    const day = 86_400_000;
    const feed = Array.from({ length: 32 }, (_, i) =>
      makeEpisode({ id: `d${i}`, guid: `d${i}`, pubDate: T0 - (31 - i) * day })
    );
    const allNew = { ...DEFAULT_PODCAST_SETTINGS, autoDownload: 'all_new' as const };
    const settings = { ...allNew, episodesToKeep: 'all' as const };
    // A gPodder subscribe whose episode write failed, and an offline restore whose
    // membership moved the line back: both rows sit 31 days back with no episodes.
    const cutShort = makePodcast({ ...anchoredSubscribeTimes(T0, T0 - 31 * day, feed), settings });
    const restoredOffline = makePodcast({
      subscribedAt: T0 - 31 * day,
      peerSubscribedAt: T0,
      settings,
    });
    const everyId = new Set(feed.map((ep) => ep.id));
    for (const show of [cutShort, restoredOffline]) {
      // The new-episode rule would take the whole feed.
      const asNew = selectEpisodesForAutoDownload(show, feed, DEFAULT_GLOBAL_SETTINGS, everyId);
      assert.equal(asNew.length, 32);
      assert.deepEqual(selectInitialSubscribeDownloads(show, feed, DEFAULT_GLOBAL_SETTINGS, T0), [
        'd31',
      ]);
    }
    // The refresh picks the first-subscribe rule for a row saved without its episodes.
    const storeSrc = fs.readFileSync(
      path.resolve(__dirname, '../../..', 'src/store/usePineStore.ts'),
      'utf8'
    );
    const refresh = storeSrc.slice(storeSrc.indexOf('const latestById = new Map<string, Episode>();'));
    const first = refresh.indexOf('const isFirstEpisodeStore = latestPodcast.awaitingFirstEpisodes');
    const merge = refresh.indexOf('for (const incoming of res.parsed.episodes) {');
    assert.ok(first !== -1 && first < merge, 'decided before the merge stores episodes');
    assert.ok(refresh.includes('? selectInitialSubscribeDownloads(\n                  mergedPodcast,'));
  });

  it('only a row saved without its episodes gets the first-store rules', () => {
    const storeSrc = fs.readFileSync(
      path.resolve(__dirname, '../../..', 'src/store/usePineStore.ts'),
      'utf8'
    );
    // A live Add has a single transaction even for an empty response.
    assert.ok(storeSrc.includes('await PineDatabase.commitSubscription('));
    // The offline restore: both fallback rows are marked.
    assert.equal(storeSrc.split('              awaitingFirstEpisodes: true,\n            };').length - 1, 1);
    assert.equal(storeSrc.split('                    awaitingFirstEpisodes: true,\n                  };').length - 1, 1);
    // The refresh reads the mark, not an empty list, and its episode write ends the wait.
    const refresh = storeSrc.slice(storeSrc.indexOf('const latestById = new Map<string, Episode>();'));
    assert.ok(refresh.includes('const isFirstEpisodeStore = latestPodcast.awaitingFirstEpisodes === true;'));
    assert.ok(refresh.includes('firstStoreOf: isFirstEpisodeStore ? podcastId : undefined,'));
    assert.equal(refresh.includes('latestById.size === 0'), false);
    // The empty-feed subscribe and a legacy row are not marked: two releases refresh normally.
    const allNew = { ...DEFAULT_PODCAST_SETTINGS, autoDownload: 'all_new' as const };
    const show = makePodcast({ subscribedAt: T0 - 10_000, settings: allNew });
    const releases = [1, 2].map((n) =>
      makeEpisode({ id: `x${n}`, guid: `x${n}`, pubDate: T0 - 10_000 + n * 1_000 })
    );
    const isFirstEpisodeStore = show.awaitingFirstEpisodes === true;
    assert.equal(isFirstEpisodeStore, false);
    const effects = refreshNewEpisodeEffects(releases, isFirstEpisodeStore, true);
    assert.equal(effects.notify, true);
    assert.deepEqual(effects.archive.map((ep) => ep.id), ['x1', 'x2']);
    const newIds = new Set(['x1', 'x2']);
    assert.deepEqual(
      selectEpisodesForAutoDownload(show, releases, DEFAULT_GLOBAL_SETTINGS, newIds),
      ['x2', 'x1']
    );
  });

  it('a row waiting for its first episodes sends no conditional headers, so it cannot get 304', () => {
    const restored = { etag: '"v1"', lastModified: 'Tue, 01 Dec 2026 10:00:00 GMT' };
    assert.deepEqual(refreshValidators({ ...restored, awaitingFirstEpisodes: true }, false), {});
    assert.deepEqual(refreshValidators(restored, false), restored);
    assert.deepEqual(refreshValidators(restored, true), {});
    const storeSrc = fs.readFileSync(
      path.resolve(__dirname, '../../..', 'src/store/usePineStore.ts'),
      'utf8'
    );
    const fetch = storeSrc.slice(storeSrc.indexOf('const res = await fetchAndParseFeed(podcastAtStart.feedUrl, {'));
    const call = fetch.slice(0, fetch.indexOf('});'));
    assert.ok(call.includes('...refreshValidators(podcastAtStart, bypassConditionalCache),'));
    assert.equal(/etag:|lastModified:/.test(call), false);
  });

  it('the first downloads are picked after the pending states apply', () => {
    const storeSrc = fs.readFileSync(
      path.resolve(__dirname, '../../..', 'src/store/usePineStore.ts'),
      'utf8'
    );
    const work = storeSrc.slice(storeSrc.indexOf('const work = (async () => {'));
    const pending = work.indexOf('await applyPendingStatesForPodcast(podcast.id);');
    const pick = work.indexOf('startInitialSubscribeDownloads(podcast.id);');
    assert.ok(pending !== -1 && pick > pending);
    const helper = storeSrc.slice(
      storeSrc.indexOf('const startInitialSubscribeDownloads = (podcastId: string) => {'),
      storeSrc.indexOf('const applyGPodderRemoteAdds =')
    );
    assert.ok(helper.includes('const liveEpisodes = s.episodes.filter((e) => e.podcastId === podcastId);'));
    assert.ok(helper.includes('selectInitialSubscribeDownloads(podcast, liveEpisodes, s.settings)'));
    const refresh = storeSrc.slice(storeSrc.indexOf('const latestById = new Map<string, Episode>();'));
    const refreshPending = refresh.indexOf('await applyPendingStatesForPodcast(podcastId);');
    const refreshPick = refresh.indexOf('get().episodes.filter((e) => e.podcastId === podcastId),');
    assert.ok(refreshPending !== -1 && refreshPick > refreshPending);
    // A restore marks the newest episode played and the one before it in progress. Picked
    // before the pending states, the played one would download; after them, the next one.
    const latest3 = { ...DEFAULT_PODCAST_SETTINGS, autoDownload: 'latest_3' as const };
    const show = makePodcast({ settings: { ...latest3, episodesToKeep: 'all' } });
    const eps = [1, 2, 3].map((n) =>
      makeEpisode({ id: `p${n}`, guid: `p${n}`, pubDate: T0 - 3_000 + n * 1_000 })
    );
    assert.deepEqual(selectInitialSubscribeDownloads(show, eps, DEFAULT_GLOBAL_SETTINGS, T0), ['p3']);
    const restoredState = (guid: string, isPlayed: boolean, positionMs: number) => ({
      key: `restore::${guid}`,
      source: 'restore' as const,
      podcastFeedUrl: FEED,
      createdAt: T0,
      revision: T0,
      restore: { podcastFeedUrl: FEED, guid, positionMs, isPlayed, isStarred: false, bookmarks: [] },
    });
    const pendingStates = [restoredState('p3', true, 0), restoredState('p2', false, 60_000)];
    const { changed } = resolvePendingStates(pendingStates, eps, actionCtx);
    const afterPending = eps.map((ep) => changed.find((c) => c.id === ep.id) ?? ep);
    assert.deepEqual(
      selectInitialSubscribeDownloads(show, afterPending, DEFAULT_GLOBAL_SETTINGS, T0),
      ['p2']
    );
  });

  it('a cloud restore picks first downloads after its episode states apply', () => {
    const latest3 = { ...DEFAULT_PODCAST_SETTINGS, autoDownload: 'latest_3' as const };
    const show = makePodcast({ settings: { ...latest3, episodesToKeep: 'all' } });
    const eps = [1, 2, 3].map((n) =>
      makeEpisode({ id: `p${n}`, guid: `p${n}`, pubDate: T0 - 3_000 + n * 1_000 })
    );
    const raw = [
      { podcastFeedUrl: FEED, guid: 'p3', positionMs: 0, isPlayed: true, isStarred: false, bookmarks: [] },
      { podcastFeedUrl: FEED, guid: 'p2', positionMs: 60_000, isPlayed: false, isStarred: false, bookmarks: [] },
    ];
    const { apply } = partitionEpisodeStates(normalizeRestoredStates(raw), eps, new Map([['pod_1', FEED]]));
    const restored = apply.map(({ episode, state }) => applyRestoredState(episode, state, T0));
    const live = eps.map((ep) => restored.find((r) => r.id === ep.id) ?? ep);
    // Picked before the states, the played p3 would download and p2 would not.
    assert.deepEqual(selectInitialSubscribeDownloads(show, eps, DEFAULT_GLOBAL_SETTINGS, T0), ['p3']);
    assert.deepEqual(selectInitialSubscribeDownloads(show, live, DEFAULT_GLOBAL_SETTINGS, T0), ['p2']);
    // The store: the cloud restore subscribes without downloads and picks after step 4.
    const storeSrc = fs.readFileSync(
      path.resolve(__dirname, '../../..', 'src/store/usePineStore.ts'),
      'utf8'
    );
    const cloud = storeSrc.slice(
      storeSrc.indexOf('// 3. Podcasts (restore in parallel batches'),
      storeSrc.indexOf('// Stamp lastRestoredAt on all restored categories')
    );
    assert.ok(cloud.includes('skipAutoDownload: true,'));
    assert.ok(cloud.includes('if (!existingPod || !isSubscribedShow(existingPod)) newlySubscribedIds.add(subscribed.id);'));
    const states = cloud.indexOf('await applyRestoredEpisodeStates(snap.episodeStates, skippedShows);');
    const pick = cloud.indexOf('for (const podcastId of newlySubscribedIds) startInitialSubscribeDownloads(podcastId);');
    assert.ok(states !== -1 && pick > states);
    // Three callers only: subscribeToFeed, the cloud restore, and a Pear merge after one batch of
    // listing questions (ADR-047). The JSON restore downloads nothing.
    assert.equal(storeSrc.split('startInitialSubscribeDownloads(').length - 1, 3);
  });

  it('an empty successful refresh ends the wait; the next releases refresh normally', () => {
    const storeSrc = fs.readFileSync(
      path.resolve(__dirname, '../../..', 'src/store/usePineStore.ts'),
      'utf8'
    );
    const start = storeSrc.indexOf('const mergedPodcast: Podcast = {');
    const merged = storeSrc.slice(start, storeSrc.indexOf('};', start));
    // Memory: the refreshed record never keeps the mark. SQLite: the batch clears it, even empty.
    assert.ok(merged.includes('awaitingFirstEpisodes: undefined,'));
    assert.ok(storeSrc.includes('firstStoreOf: isFirstEpisodeStore ? podcastId : undefined,'));
    // The 304 path keeps the mark: it never reaches the merge.
    const notModified = storeSrc.indexOf('if (res.notModified || !res.parsed) {');
    assert.ok(notModified !== -1 && notModified < start);
    // The next refresh with two releases: one notification, two Archive calls, two downloads.
    const show = makePodcast({
      subscribedAt: T0 - 10_000,
      settings: { ...DEFAULT_PODCAST_SETTINGS, autoDownload: 'all_new' },
    });
    const releases = [1, 2].map((n) =>
      makeEpisode({ id: `y${n}`, guid: `y${n}`, pubDate: T0 - 10_000 + n * 1_000 })
    );
    const effects = refreshNewEpisodeEffects(releases, show.awaitingFirstEpisodes === true, true);
    assert.equal(effects.notify, true);
    assert.equal(effects.archive.length, 2);
    const ids = selectEpisodesForAutoDownload(show, releases, DEFAULT_GLOBAL_SETTINGS, new Set(['y1', 'y2']));
    assert.equal(ids.length, 2);
  });

  it('a first episode store announces and archives nothing; a later new episode does both', () => {
    const backCatalogue = [1, 2, 3].map((n) => makeEpisode({ id: `b${n}`, guid: `b${n}` }));
    assert.deepEqual(refreshNewEpisodeEffects(backCatalogue, true, true), {
      notify: false,
      archive: [],
    });
    // The second refresh finds one new episode: one notification, one Archive call.
    const fresh = makeEpisode({ id: 'n1', guid: 'n1' });
    const second = refreshNewEpisodeEffects([fresh], false, true);
    assert.equal(second.notify, true);
    assert.deepEqual(second.archive.map((ep) => ep.id), ['n1']);
    assert.equal(refreshNewEpisodeEffects([fresh], false, false).notify, false);
    // The refresh sends both only through these effects.
    const storeSrc = fs.readFileSync(
      path.resolve(__dirname, '../../..', 'src/store/usePineStore.ts'),
      'utf8'
    );
    const start = storeSrc.indexOf('const latestById = new Map<string, Episode>();');
    const refresh = storeSrc.slice(start, storeSrc.indexOf('await adoptMovedFeedUrl(', start));
    assert.ok(refresh.includes('isFirstEpisodeStore,\n              mergedPodcast.settings.notificationsEnabled'));
    assert.ok(refresh.includes('if (effects.notify) {'));
    assert.ok(refresh.includes('for (const newEp of effects.archive) {'));
    assert.equal(refresh.split('maybeAutoArchiveEpisode(').length - 1, 1);
    assert.equal(refresh.split('notifyNewEpisodes(').length - 1, 1);
  });

  it('a gPodder add keeps membership at now, so an older Pear tombstone cannot remove it', () => {
    const lastSyncedAt = T0 - 60_000;
    const feed = [makeEpisode({ pubDate: T0 - 120_000 }), makeEpisode({ id: 'ep_2', guid: 'g2' })];
    const times = anchoredSubscribeTimes(T0, lastSyncedAt, feed);
    assert.deepEqual(times, { subscribedAt: lastSyncedAt, peerSubscribedAt: T0 });
    const added = snapshot('dev_a', { podcasts: [makePodcast(times)] });
    assert.equal(added.subscriptions[FEED].subscribedAt, T0);
    assert.equal(added.subscriptions[FEED].updatedAt, T0);
    const tombstone = snapshot('dev_c', { unsubscribedFeeds: { [FEED]: T0 - 30_000 } });
    assert.deepEqual(mergePearSnapshots(added, tombstone).feedsToUnsubscribe, []);
  });

  it('a gPodder anchor applies only when the feed lists an episode at or before it', () => {
    const anchor = T0 - 60_000;
    const undated = [makeEpisode({ pubDate: 0, addedAt: T0 }), makeEpisode({ pubDate: 0, addedAt: T0 })];
    assert.deepEqual(anchoredSubscribeTimes(T0, anchor, undated), { subscribedAt: T0 });
    const allNewer = [makeEpisode({ pubDate: anchor + 1 }), makeEpisode({ pubDate: T0 })];
    assert.deepEqual(anchoredSubscribeTimes(T0, anchor, allNewer), { subscribedAt: T0 });
    const normal = [makeEpisode({ pubDate: anchor }), makeEpisode({ pubDate: T0 })];
    assert.equal(anchoredSubscribeTimes(T0, anchor, normal).subscribedAt, anchor);
    assert.deepEqual(anchoredSubscribeTimes(T0, undefined, normal), { subscribedAt: T0 });
    assert.deepEqual(anchoredSubscribeTimes(T0, T0, normal), { subscribedAt: T0 });
  });

  it('a gPodder anchor needs every episode dated: a mixed feed starts its backlog now', () => {
    const anchor = T0 - 60_000;
    const mixed = [
      makeEpisode({ id: 'dated', guid: 'dated', pubDate: anchor - 1_000 }),
      makeEpisode({ id: 'undated', guid: 'undated', pubDate: 0, addedAt: T0 }),
    ];
    assert.deepEqual(anchoredSubscribeTimes(T0, anchor, mixed), { subscribedAt: T0 });
    // With the anchor, the undated episode would list after the line and count as new.
    const index = buildBacklogIndex([makePodcast({ subscribedAt: T0 })], mixed);
    assert.equal(index.newestAtSubscribeByPodcastId.get('pod_1')?.episodeId, 'undated');
    assert.deepEqual(anchoredSubscribeTimes(T0, anchor, []), { subscribedAt: T0 });
  });

  it('an undated gPodder feed keeps "Newest only" on: one episode counts', () => {
    const undated = ['a', 'b', 'c'].map((id) =>
      makeEpisode({ id, guid: id, pubDate: 0, addedAt: T0 })
    );
    const show = makePodcast(anchoredSubscribeTimes(T0, T0 - 60_000, undated));
    const index = buildBacklogIndex([show], undated);
    assert.equal(index.newestAtSubscribeByPodcastId.has('pod_1'), true);
  });

  it('a retried gPodder add keeps the anchor it was first tried with', () => {
    const feed = 'https://a.example/feed';
    const other = 'https://b.example/feed';
    const pending = [{ feedUrl: feed, backlogAnchor: T0 - 5_000 }, { feedUrl: other }];
    assert.deepEqual(withBacklogAnchors([feed, other], pending, T0), [
      { feedUrl: feed, backlogAnchor: T0 - 5_000 },
      { feedUrl: other, backlogAnchor: T0 },
    ]);
    // Older builds read `urls` and ignore the anchors beside them.
    const stored = JSON.parse(serializeGPodderPendingAdds('id', pending));
    assert.deepEqual(stored.urls, [feed, other]);
    assert.deepEqual(parseGPodderPendingAdds(stored, 'id'), pending);
    assert.deepEqual(parseGPodderPendingAdds(stored, 'other-account'), []);
  });

  it('a fresh add of a URL whose retry a local unsubscribe cancelled takes the current anchor', () => {
    const feed = 'https://a.example/feed';
    const pending = [{ feedUrl: feed, backlogAnchor: T0 - 20 * 86_400_000 }];
    assert.deepEqual(planAnchoredRemoteAdds(pending, [feed], [], [feed], T0), [
      { feedUrl: feed, backlogAnchor: T0 },
    ]);
    // A retry that survives keeps its first anchor, also when the pull lists it again.
    assert.deepEqual(planAnchoredRemoteAdds(pending, [feed], [], [], T0), pending);
    // A local unsubscribe with no new add cancels the retry, as before.
    assert.deepEqual(planAnchoredRemoteAdds(pending, [], [], [feed], T0), []);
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

  it('a cloud backup record keeps the id it listed, never one normalization filled in (1.0.2 review: Astra F7, Neon F1, Carbon F1)', () => {
    const X = 'https://x.example.com/feed.xml';
    const Y = 'https://y.example.com/feed.xml';
    const A_ID = stableId('pod', X);
    const movedA = { movedShowFeedUrl: Y, movedShowId: A_ID };
    const snapshotWith = (podcasts: Record<string, unknown>[]) =>
      parseCloudBackupSnapshot(
        JSON.stringify({ schemaVersion: 1, app: 'Spruce', updatedAt: 1, deviceId: 'd', categories: {}, podcasts })
      );
    // B at X lists no id (or a blank one): the filled id equals A's, but names no library show.
    for (const id of [undefined, '', '   ']) {
      const snap = snapshotWith([{ id, feedUrl: X, title: 'B' }]);
      assert.equal(snap.podcasts?.[0].id, A_ID);
      assert.deepEqual(snap.listedPodcastIds, [undefined]);
      assert.equal(skippedShowStatesTarget(snap.listedPodcastIds?.[0], movedA, feedUrlsOfRestoredShows(snap.podcasts ?? [])), undefined);
    }
    // A record that lists A's own id, with spaces around it, is A from before its move.
    const listed = snapshotWith([{ title: 'Gone' }, { id: ` ${A_ID} `, feedUrl: X, title: 'A' }]);
    assert.deepEqual(listed.listedPodcastIds, [A_ID], 'aligned with the records kept');
    assert.equal(skippedShowStatesTarget(listed.listedPodcastIds?.[0], movedA, feedUrlsOfRestoredShows(listed.podcasts ?? [])), Y);
  });

  it('a JSON backup record whose listed id has spaces around it is still that show (1.0.2 review: Carbon F1)', () => {
    const X = 'https://x.example.com/feed.xml';
    const A_ID = stableId('pod', X);
    const backup = parsePineBackup(
      JSON.stringify({ schemaVersion: 1, settings: {}, podcasts: [{ id: ` ${A_ID} `, feedUrl: X, title: 'A' }], playlists: [], episodeStates: [] })
    );
    assert.deepEqual(backup.listedPodcastIds, [A_ID]);
  });

  it('a backup record with a blank feed address is no show (1.0.2 review: Carbon F7)', () => {
    for (const feedUrl of ['', '   ']) {
      assert.equal(normalizeBackupPodcast({ feedUrl, title: 'Blank' }), null);
      const snap = parseCloudBackupSnapshot(
        JSON.stringify({ schemaVersion: 1, app: 'Spruce', updatedAt: 1, deviceId: 'd', categories: {}, podcasts: [{ feedUrl, title: 'Blank' }] })
      );
      assert.deepEqual(snap.podcasts, []);
    }
  });

  it('a JSON backup leaves out a blank-feed record and keeps the rest, ids aligned (round 2: DeepSeek F1)', () => {
    const X = 'https://x.example.com/feed.xml';
    const backup = parsePineBackup(
      JSON.stringify({
        schemaVersion: 1,
        settings: {},
        podcasts: [{ id: 'blank', feedUrl: '  ', title: 'Blank' }, { id: 'good', feedUrl: X, title: 'Good' }],
        playlists: [],
        episodeStates: [],
      })
    );
    assert.deepEqual(backup.podcasts.map((p) => p.feedUrl), [X]);
    assert.deepEqual(backup.listedPodcastIds, ['good']);
    // A record that is broken in any other way still refuses the whole file.
    assert.throws(
      () => parsePineBackup(JSON.stringify({ schemaVersion: 1, settings: {}, podcasts: [{ feedUrl: X }], playlists: [], episodeStates: [] })),
      /invalid podcast entry/
    );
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

  it('Mark Unplayed survives a same-device echo and the lowest peer threshold', () => {
    const ep = makeEpisode({ positionMs: 3_059_000, updatedAt: T0 - 10 });
    const actions = buildPlayedStateActions([ep], new Map([['pod_1', makePodcast()]]), false, T0);
    const echo = actions.map(a => {
      const payload = toGPodderPayload(a, 'this-device');
      assert.ok(payload);
      return payload;
    });
    for (const markPlayedThresholdPercent of [85, 90, 95, 98, 100]) {
      const { changed } = applyRemoteActions([ep], echo, { ...actionCtx, markPlayedThresholdPercent });
      assert.deepEqual(changed.map(e => [e.positionMs, e.isPlayed]), [[ep.positionMs, false]]);
    }
    const peer = makeEpisode({ isPlayed: true, playedAt: T0 - 20, updatedAt: T0 - 20 });
    const { changed } = applyRemoteActions([peer], echo, actionCtx);
    assert.deepEqual(changed.map(e => [e.isPlayed, e.playedAt]), [[false, undefined]]);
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
      assert.ok(payload);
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

  it('E16: JSON and cloud backups both keep an explicit Mark Unplayed', () => {
    const unplayed = makeEpisode({ id: 'u', guid: 'u', updatedAt: T0 });
    const untouched = makeEpisode({ id: 'v', guid: 'v' });
    const json = JSON.parse(
      serializePineBackup(DEFAULT_GLOBAL_SETTINGS, [makePodcast()], [unplayed, untouched], [])
    );
    assert.deepEqual(json.episodeStates.map((st: { guid: string }) => st.guid), ['u']);
    const cloud = buildCloudBackupSnapshot({
      deviceId: 'dev',
      settings: DEFAULT_GLOBAL_SETTINGS,
      podcasts: [makePodcast()],
      episodes: [unplayed, untouched],
      playlists: [],
      nowMs: T0,
    });
    assert.deepEqual(cloud.episodeStates?.map((st) => st.guid), ['u']);
  });

  it('E16: a JSON backup keeps each state\'s revision, so a restore never stamps it newest', () => {
    const played = makeEpisode({ isPlayed: true, updatedAt: T0 - 9_000 });
    const json = serializePineBackup(DEFAULT_GLOBAL_SETTINGS, [makePodcast()], [played], []);
    assert.equal(JSON.parse(json).episodeStates[0].updatedAt, T0 - 9_000);
    const restored = normalizeRestoredStates(parsePineBackup(json, T0).episodeStates);
    assert.equal(restored[0].updatedAt, T0 - 9_000);
    // An older export has no revision: the restore time stays the fallback.
    const legacy = JSON.parse(json);
    delete legacy.episodeStates[0].updatedAt;
    const parsed = parsePineBackup(JSON.stringify(legacy), T0);
    assert.equal(normalizeRestoredStates(parsed.episodeStates)[0].updatedAt, undefined);
  });

  it('E16: a JSON revision past tomorrow, or not a time, is dropped for the restore time', () => {
    const json = JSON.parse(
      serializePineBackup(
        DEFAULT_GLOBAL_SETTINGS,
        [makePodcast()],
        [makeEpisode({ isPlayed: true, updatedAt: T0 })],
        []
      )
    );
    const revisionAfterParse = (updatedAt: unknown) => {
      json.episodeStates[0].updatedAt = updatedAt;
      return parsePineBackup(JSON.stringify(json), T0).episodeStates[0].updatedAt;
    };
    assert.equal(revisionAfterParse(T0 + MAX_TIME_AHEAD_MS), T0 + MAX_TIME_AHEAD_MS);
    assert.equal(revisionAfterParse(T0 + MAX_TIME_AHEAD_MS + 1), undefined);
    for (const bad of [String(T0), 0, -1]) assert.equal(revisionAfterParse(bad), undefined);
  });

  it('E16: a pending restore state keeps its revision in a new backup, so a newer peer state wins', () => {
    const [t1, t2, t3] = [T0 - 3_000, T0 - 2_000, T0];
    const legacy = {
      podcastFeedUrl: FEED,
      guid: 'later',
      positionMs: 1_000,
      isPlayed: false,
      isStarred: false,
      bookmarks: [],
    };
    // Restored at t1 without a revision while its episode is absent: it waits with t1.
    const exported = pendingRestoreStates(pendingFromRestoreStates([legacy], t1, t1));
    assert.equal(exported[0].updatedAt, t1);
    const json = serializePineBackup(DEFAULT_GLOBAL_SETTINGS, [makePodcast()], [], [], exported);
    const cloud = buildCloudBackupSnapshot({
      deviceId: 'dev',
      settings: DEFAULT_GLOBAL_SETTINGS,
      podcasts: [makePodcast()],
      episodes: [],
      playlists: [],
      pendingEpisodeStates: exported,
      nowMs: t3,
    });
    const fromJson = normalizeRestoredStates(parsePineBackup(json, t3).episodeStates);
    const fromCloud = normalizeRestoredStates(cloud.episodeStates ?? []);
    for (const states of [fromJson, fromCloud]) {
      // Restored again at t3: it still waits with t1, so the peer's t2 progress stays.
      const waiting = pendingFromRestoreStates(states, t3, t3);
      assert.equal(waiting[0].revision, t1);
      const peers = makeEpisode({ id: 'ep_l', guid: 'later', positionMs: 9_000, updatedAt: t2 });
      assert.deepEqual(resolvePendingStates(waiting, [peers], actionCtx).changed, []);
    }
  });

  it('E16: imported media in a legacy JSON are not restored and never exported again', () => {
    const importedState = {
      podcastFeedUrl: IMPORTED_MEDIA_FEED_URL,
      guid: 'local',
      positionMs: 99_000,
      isPlayed: true,
      isStarred: false,
      bookmarks: [],
    };
    const legacy = JSON.parse(serializePineBackup(DEFAULT_GLOBAL_SETTINGS, [], [], []));
    legacy.episodeStates = [importedState];
    const states = normalizeRestoredStates(parsePineBackup(JSON.stringify(legacy), T0).episodeStates);
    assert.deepEqual(states, []);
    // The local imported file keeps its own progress; nothing waits as pending.
    const local = makeEpisode({ id: 'l', guid: 'local', podcastId: 'pod_x', positionMs: 5 });
    const byId = new Map([['pod_x', IMPORTED_MEDIA_FEED_URL]]);
    assert.deepEqual(partitionEpisodeStates(states, [local], byId), { apply: [], pending: [] });
    // A show with that URL is left out even without the imported flag (an older container).
    const container = makePodcast({ id: 'pod_x', feedUrl: IMPORTED_MEDIA_FEED_URL });
    const played = { ...local, isPlayed: true };
    const json = JSON.parse(
      serializePineBackup(DEFAULT_GLOBAL_SETTINGS, [container], [played], [], [importedState])
    );
    assert.deepEqual(json.episodeStates, []);
    const cloud = buildCloudBackupSnapshot({
      deviceId: 'dev',
      settings: DEFAULT_GLOBAL_SETTINGS,
      podcasts: [container],
      episodes: [played],
      playlists: [],
      pendingEpisodeStates: [importedState],
      nowMs: T0,
    });
    assert.deepEqual(cloud.episodeStates, []);
  });

  it('E16: a JSON backup leaves imported media out, as the cloud backup does', () => {
    const imported = makePodcast({
      id: 'pod_local',
      feedUrl: 'pine://imported-media',
      isImportedMedia: true,
    });
    const local = makeEpisode({ id: 'l', guid: 'l', podcastId: 'pod_local', isPlayed: true });
    const pendingLocal = {
      podcastFeedUrl: 'pine://imported-media',
      guid: 'gone',
      positionMs: 5,
      isPlayed: false,
      isStarred: false,
      bookmarks: [],
    };
    const pendingFeed = { ...pendingLocal, podcastFeedUrl: FEED, guid: 'later' };
    const json = JSON.parse(
      serializePineBackup(
        DEFAULT_GLOBAL_SETTINGS,
        [makePodcast(), imported],
        [local, makeEpisode({ isStarred: true })],
        [],
        [pendingLocal, pendingFeed]
      )
    );
    assert.deepEqual(json.podcasts.map((p: Podcast) => p.id), ['pod_1']);
    assert.deepEqual(json.episodeStates.map((st: { guid: string }) => st.guid), ['g1', 'later']);
  });

  it('E16: backups leave the local wait-for-first-episodes mark out', () => {
    const waiting = makePodcast({ awaitingFirstEpisodes: true });
    const json = JSON.parse(serializePineBackup(DEFAULT_GLOBAL_SETTINGS, [waiting], [], []));
    assert.equal('awaitingFirstEpisodes' in json.podcasts[0], false);
    const cloud = buildCloudBackupSnapshot({
      deviceId: 'dev',
      settings: DEFAULT_GLOBAL_SETTINGS,
      podcasts: [waiting],
      episodes: [],
      playlists: [],
      nowMs: T0,
    });
    assert.equal('awaitingFirstEpisodes' in (cloud.podcasts?.[0] ?? {}), false);
    assert.equal(cloud.podcasts?.[0].settings.hasPassword, false);
  });

  it('E16: backup exports carry the membership time beside the backlog line', () => {
    const show = makePodcast({ peerSubscribedAt: T0 + 500 });
    const json = JSON.parse(serializePineBackup(DEFAULT_GLOBAL_SETTINGS, [show], [], []));
    assert.equal(json.podcasts[0].peerSubscribedAt, T0 + 500);
    assert.equal(json.podcasts[0].subscribedAt, T0);
    const cloud = buildCloudBackupSnapshot({
      deviceId: 'dev',
      settings: DEFAULT_GLOBAL_SETTINGS,
      podcasts: [show],
      episodes: [],
      playlists: [],
      nowMs: T0,
    });
    assert.equal(cloud.podcasts?.[0].peerSubscribedAt, T0 + 500);
    assert.equal(cloud.podcasts?.[0].subscribedAt, T0);
  });

  it('E16: a restored show keeps its membership, so an older tombstone cannot remove it', () => {
    const show = makePodcast({ peerSubscribedAt: T0 + 500 });
    const json = serializePineBackup(DEFAULT_GLOBAL_SETTINGS, [show], [], []);
    const restored = parsePineBackup(json, T0 + 1_000).podcasts[0];
    assert.equal(restored.subscribedAt, T0);
    assert.equal(restored.peerSubscribedAt, T0 + 500);
    const anchors = restoredShowAnchors(restored, T0 + 1_000);
    assert.equal(anchors.remotePeerSubscribedAt, T0 + 500);
    const tombstone = snapshot('dev_c', { unsubscribedFeeds: { [FEED]: T0 + 300 } });
    const merged = mergePearSnapshots(snapshot('dev_a', { podcasts: [restored] }), tombstone);
    assert.deepEqual(merged.feedsToUnsubscribe, []);
  });

  it('E16: a restore drops a membership time before the subscribe or past tomorrow', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const restoredPeer = (peerSubscribedAt: unknown) => {
      const raw = { ...makePodcast(), peerSubscribedAt };
      const empty = JSON.parse(serializePineBackup(DEFAULT_GLOBAL_SETTINGS, [], [], []));
      const json = JSON.stringify({ ...empty, podcasts: [raw] });
      return parsePineBackup(json, T0).podcasts[0].peerSubscribedAt;
    };
    assert.equal(restoredPeer(T0), T0);
    assert.equal(restoredPeer(T0 + DAY), T0 + DAY);
    assert.equal(restoredPeer(T0 - 1), undefined);
    assert.equal(restoredPeer(T0 + DAY + 1), undefined);
    assert.equal(restoredPeer('soon'), undefined);
    assert.equal(restoredPeer(null), undefined);
    // A show without a subscribe time still needs a real membership time.
    assert.equal(restoredPeerSubscribedAt(0, 0, T0), undefined);
    assert.equal(restoredPeerSubscribedAt(-1, 0, T0), undefined);
    assert.equal(restoredPeerSubscribedAt(T0, 0, T0), T0);
    const cloudAnchors = restoredShowAnchors({ subscribedAt: 0, updatedAt: 0, peerSubscribedAt: 0 }, T0);
    assert.equal(cloudAnchors.remotePeerSubscribedAt, undefined);
    const anchors = restoredShowAnchors({ subscribedAt: T0, updatedAt: 0, peerSubscribedAt: -5 }, T0);
    assert.equal(anchors.remotePeerSubscribedAt, undefined);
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

  it('hidden show cleanup prunes local references without changing sync history', () => {
    const pod = makePodcast({ notSubscribed: true });
    const plan = planHiddenShowRemoval({ ...emptySlice, podcasts: [pod], episodes: [makeEpisode()],
      queueEpisodeIds: ['ep_1'], playlists: [makePlaylist({ manualEpisodeIds: ['ep_1', 'keep'] })],
    }, pod.id);
    assert.deepEqual(plan.next.podcasts, []);
    assert.deepEqual(plan.next.episodes, []);
    assert.deepEqual(plan.next.queueEpisodeIds, []);
    assert.deepEqual(plan.next.playlists[0].manualEpisodeIds, ['keep']);
    assert.equal(plan.next.tombstones, emptySlice.tombstones);
    assert.equal(plan.next.subscriptionDeltas, emptySlice.subscriptionDeltas);
    assert.equal(plan.delta, null);
    assert.equal(plan.tombstoned, false);
  });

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

  it('final preview – validate every redirect before sending, including relative hops', async () => {
    for (const destination of ['https://machine.local/rss', 'http://other.example/rss', 'https://127.0.0.1/rss']) {
      const seen: string[] = [];
      await withFetch(async (url, init) => {
        seen.push(String(url));
        assert.equal(init?.redirect, 'manual');
        assert.equal(init?.credentials, 'omit');
        return new Response(null, { status: 302, headers: { Location: seen.length === 1 ? '/next' : destination } });
      }, () => assert.rejects(fetchAndParseFeed('https://public.example/rss',
        { publicPreview: true }), /public feed/i));
      assert.deepEqual(seen, ['https://public.example/rss', 'https://public.example/next']);
    }
  });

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

interface PineDatabaseUnderTest {
  loadAll: () => Promise<{ podcasts: Podcast[]; episodes: Episode[] }>;
  upsertPodcast: (p: Podcast) => Promise<void>;
  upsertEpisode: (episode: Episode) => Promise<void>;
  updateEpisodeChapters: (
    id: string, chapters: Episode['chapters'], source: Episode['chaptersSource'], previous: Episode['chapters'], requestedUrl?: string
  ) => Promise<void>;
  upsertEpisodesBatch: (eps: Episode[], options?: { firstStoreOf?: string }) => Promise<void>;
  upsertRefreshedEpisodesBatch: (
    eps: Episode[],
    options?: { firstStoreOf?: string; keepDownloadStateIds?: ReadonlySet<string>; playingEpisodeId?: string }
  ) => Promise<void>;
  updateEpisodeUserStatesBatch: (eps: Episode[]) => Promise<void>;
  markEpisodeListenerTouched: (id: string, at: number) => Promise<void>;
  commitSubscription: (params: object) => Promise<void>;
  upsertPlaylist: (playlist: Playlist) => Promise<void>;
  patchPodcastPeerSubscribedAt: (id: string, at: number) => Promise<void>;
  loadGPodderPendingAdds: (identity: string) => Promise<unknown[]>;
  saveGPodderPendingAdds: (identity: string, adds: unknown[]) => Promise<void>;
}

/** A fresh module each time, so its migrations run again on the same database. */
function openPineDatabase(sqlite: DatabaseSync): PineDatabaseUnderTest {
  const mod = loadRuntimeTsModule('src/engine/storage/database.ts', {
    'expo-sqlite': { openDatabaseAsync: async () => expoSqliteOver(sqlite) },
    'suffix:modules/pine-system-volume': { excludePodcastDatabaseFromICloudBackup: () => {} },
  }) as { PineDatabase: PineDatabaseUnderTest };
  return mod.PineDatabase;
}

describe('Android notification-only cold check', () => {
  async function fixture() {
    const sqlite = new DatabaseSync(':memory:');
    const db = openPineDatabase(sqlite);
    const show = makePodcast({
      settings: { ...DEFAULT_PODCAST_SETTINGS, notificationsEnabled: true },
      etag: '"ui"', lastModified: 'ui-date',
    });
    await db.upsertPodcast(show);
    await db.upsertEpisodesBatch([makeEpisode({ id: stableId('ep', show.id + '::g1') })]);
    const writes: string[] = [];
    const native = expoSqliteOver(sqlite);
    const options = {
      granted: true,
      current: true,
      permission: async () => true,
      beforeWrite: async () => {},
      afterWrite: async () => {},
      network: async () => ({ type: 'WIFI', isConnected: true, isInternetReachable: true }),
      schedule: async () => {},
    };
    const sent: { title: string; body: string }[] = [];
    const requests: Request[] = [];
    const episodeId = (guid: string) => stableId('ep', show.id + '::' + guid);
    const feed = (...guids: string[]) => new Response(
      '<rss version="2.0"><channel><title>Show</title>' +
        guids.map((guid) => '<item><title>Same title</title><guid>' + guid +
          '</guid><enclosure url="https://example.com/' + guid + '.mp3" type="audio/mpeg"/></item>').join('') +
        '</channel></rss>',
      { headers: { etag: '"cold"', 'last-modified': 'cold-date' } }
    );
    let respond: () => Promise<Response> = async () => feed('g1', 'g2');
    const orig = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      requests.push(new Request(url, init));
      return respond();
    };
    let wake!: () => Promise<string>;
    function boot() {
      const background = loadRuntimeTsModule('src/engine/refresh/backgroundTask.ts', {
        'react-native': { Platform: { OS: 'android' } },
        'expo-task-manager': {
          isTaskDefined: () => false,
          defineTask: (_name: string, task: typeof wake) => { wake = task; },
        },
        'expo-background-task': { BackgroundTaskResult: { Success: 'success', Failed: 'failed' } },
        'expo-notifications': {
          setNotificationHandler: () => {},
          getPermissionsAsync: async () => ({ granted: options.granted && await options.permission() }),
          scheduleNotificationAsync: async ({ content }: { content: typeof sent[number] }) => {
            await options.schedule();
            sent.push(content);
          },
        },
        'expo-network': { getNetworkStateAsync: () => options.network() },
        'expo-secure-store': { getItemAsync: async () => 'test-password' },
        'suffix:modules/pine-system-volume': { excludePodcastDatabaseFromICloudBackup: () => {} },
        'expo-sqlite': { openDatabaseAsync: async () => ({
          ...native,
          execAsync: async (sql: string) => {
            if (!sql.startsWith('PRAGMA journal_mode') && !sql.includes('CREATE TABLE IF NOT EXISTS cold_refresh')) writes.push(sql);
            return native.execAsync(sql);
          },
          runAsync: async (sql: string, params: SqlParam[]) => {
            writes.push(sql);
            await options.beforeWrite();
            const result = await native.runAsync(sql, params);
            await options.afterWrite();
            return result;
          },
        }) },
      });
      const notify = background.notifyNewEpisodes as (
        podcast: Podcast, episodes: readonly Episode[], fallbackGuids: ReadonlySet<string>, current: () => boolean
      ) => Promise<void>;
      return (episodes: Episode[], fallbackGuids: ReadonlySet<string> = new Set()) =>
        notify(show, episodes, fallbackGuids, () => options.current);
    }
    boot();
    const settings = (mins: number, wifi = false) => {
      sqlite.prepare('INSERT OR REPLACE INTO kv_store (key,value) VALUES (?,?)').run(
        'global_settings', JSON.stringify({ autoRefreshIntervalMinutes: mins, wifiOnlyRefresh: wifi })
      );
    };
    return {
      show, db, sqlite, feed, sent, requests, writes, settings, options, boot, episodeId,
      set: (key: string, value: unknown) => sqlite.prepare(
        'INSERT OR REPLACE INTO kv_store (key,value) VALUES (?,?)'
      ).run(key, JSON.stringify(value)),
      pending: (state: PendingEpisodeState) => sqlite.prepare(
        'INSERT OR REPLACE INTO pending_episode_states VALUES (?,?,?,?,?)'
      ).run(state.key, state.source, state.podcastFeedUrl, state.createdAt, JSON.stringify(state)),
      episode: (guid: string, title = 'Same title') => makeEpisode({ id: episodeId(guid), title, guid }),
      notified: (): string[] => {
        const row = sqlite.prepare('SELECT state FROM cold_refresh WHERE podcast_id = ?').get(show.id);
        return row ? JSON.parse(String(row.state)).notified : [];
      },
      respondWith: (fn: typeof respond) => { respond = fn; },
      run: async () => assert.equal(await wake(), 'success'),
      close: () => { globalThis.fetch = orig; sqlite.close(); },
    };
  }

  it('skips hidden shows on a cold wake', async () => {
    const f = await fixture();
    try {
      await f.db.upsertPodcast({ ...f.show, id: 'hidden', feedUrl: 'https://hidden.example/rss', notSubscribed: true });
      await f.run();
      assert.equal(f.requests.length, 1);
      assert.equal(f.sent.length, 1);
    } finally { f.close(); }
  });

  it('keeps validators and GUID hashes across wakes and filters only those IDs in the UI', async () => {
    const f = await fixture();
    try {
      await f.run();
      assert.deepEqual(f.sent, [{ title: 'Show', body: 'Same title' }]);
      assert.equal(f.requests[0].headers.get('if-none-match'), '"ui"');
      assert.equal(f.requests[0].headers.get('if-modified-since'), 'ui-date');
      assert.equal(f.writes.length, 1);
      assert.match(f.writes[0], /INSERT .*cold_refresh/i);
      f.boot();
      f.respondWith(async () => new Response(null, { status: 304 }));
      await f.run();
      assert.equal(f.requests[1].headers.get('if-none-match'), '"cold"');
      assert.equal(f.requests[1].headers.get('if-modified-since'), 'cold-date');
      assert.equal(f.writes.length, 1);
      f.respondWith(async () => f.feed('g1', 'g2'));
      await f.run();
      assert.equal(f.sent.length, 1);
      assert.ok(f.writes.every((sql) => /INSERT .*cold_refresh/i.test(sql)));
      assert.equal(f.sqlite.prepare('SELECT etag FROM podcasts').get()?.etag, '"ui"');
      assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM episodes').get()?.n, 1);
      const notify = f.boot();
      await notify([f.episode('g2')]);
      assert.equal(f.sent.length, 1);
      await notify([f.episode('g2'), f.episode('g3')]);
      assert.deepEqual(f.sent[1], { title: 'Show', body: 'Same title' });
      await f.db.upsertPodcast({ ...f.show, lastRefreshedAt: 1, etag: '"new-ui"' });
      await f.run();
      assert.equal(f.requests.at(-1)?.headers.get('if-none-match'), '"new-ui"');
      f.sqlite.exec('DELETE FROM podcasts');
      assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM cold_refresh').get()?.n, 0);
    } finally { f.close(); }
  });

  it('checks manual mode, due dates, first store, permission, show switch and fresh Wi-Fi for each GET', async () => {
    const f = await fixture();
    try {
      f.settings(0);
      await f.run();
      f.settings(30, true);
      f.options.granted = false;
      await f.run();
      f.options.granted = true;
      // The restore marker is insert-only. An upsert cannot set it on a live row.
      f.sqlite.exec('UPDATE podcasts SET awaiting_first_episodes = 1');
      await f.run();
      f.sqlite.exec('UPDATE podcasts SET awaiting_first_episodes = 0');
      for (const override of [
        { nextRefreshAt: Date.now() + 60000 },
        { settings: DEFAULT_PODCAST_SETTINGS }, { isImportedMedia: true },
      ]) {
        await f.db.upsertPodcast({ ...f.show, ...override });
        await f.run();
      }
      await f.db.upsertPodcast({ ...f.show,
        settings: { ...f.show.settings, username: 'user', hasPassword: true } });
      let reads = 0;
      for (const type of ['UNKNOWN', 'VPN', 'CELLULAR', 'NONE']) {
        f.options.network = async () => ({ type, isConnected: true, isInternetReachable: true });
        await f.run();
      }
      f.options.network = async () => { throw new Error('no network state'); };
      await f.run();
      assert.equal(f.requests.length, 0);
      assert.equal(f.writes.length, 0);
      await f.db.upsertPodcast({ ...f.show, id: 'b', feedUrl: FEED + '?b' });
      f.options.network = async () => {
        reads++;
        return { type: 'WIFI', isConnected: true, isInternetReachable: true };
      };
      await f.run();
      assert.equal(reads, 2);
      assert.equal(f.requests.length, 2);
      const auth = f.requests.find((r) => r.url === FEED)?.headers.get('authorization');
      assert.equal(auth, 'Basic ' + Buffer.from('user:test-password').toString('base64'));
      assert.equal(f.requests.find((r) => r.url !== FEED)?.headers.get('authorization'), null);
      assert.ok(f.sent.some((s) => s.body === '2 new episodes, including "Same title"'));
    } finally { f.close(); }
  });

  it('does not advance validators on HTTP error or a subscription change mid-request', async () => {
    const f = await fixture();
    try {
      f.respondWith(async () => new Response(null, { status: 503 }));
      await f.run();
      f.respondWith(async () => {
        await f.db.upsertPodcast({ ...f.show, settings: DEFAULT_PODCAST_SETTINGS });
        return f.feed('g2');
      });
      await f.run();
      assert.equal(f.requests.length, 2);
      assert.equal(f.writes.length, 0);
      assert.equal(f.sent.length, 0);
    } finally { f.close(); }
  });

  it('waits only for the overlapping alert, including when the UI starts during delivery', async () => {
    const f = await fixture();
    try {
      const notify = f.boot();
      let started!: () => void;
      const delivering = new Promise<void>((resolve) => { started = resolve; });
      let finish!: () => void;
      const scheduled = new Promise<void>((resolve) => { finish = resolve; });
      f.options.schedule = () => { started(); return scheduled; };
      const cold = f.run();
      await delivering;
      const ui = notify([f.episode('g2')]);
      finish();
      await Promise.all([cold, ui]);
      assert.equal(f.sent.length, 1);
      f.respondWith(async () => {
        await f.db.upsertEpisodesBatch([f.episode('g3')]);
        return f.feed('g3');
      });
      await f.run();
      assert.equal(f.sent.length, 1, 'a foreground insert won the second race');
    } finally { f.close(); }
  });

  it('uses the normal conditional GET and redirect policy, with a fresh network decision per feed', async () => {
    const f = await fixture();
    try {
      f.settings(30, true);
      const login = { username: 'listener', hasPassword: true };
      const privateShow = { ...f.show, settings: { ...f.show.settings, ...login } };
      await f.db.upsertPodcast(privateShow);
      await f.db.upsertPodcast({ ...privateShow, id: 'other', feedUrl: FEED + '?other' });
      let reads = 0;
      f.options.network = async () => ({
        type: ++reads === 1 ? 'WIFI' : 'CELLULAR', isConnected: true, isInternetReachable: true,
      });
      await f.run();
      assert.equal(reads, 2);
      assert.equal(f.requests.length, 1);
      // Workers run concurrently. Compare whichever request got the Wi-Fi reading.
      await fetchAndParseFeed(f.requests[0].url, {
        username: login.username, password: 'test-password', etag: f.show.etag,
        lastModified: f.show.lastModified, existingPodcastId: f.show.id,
      });
      const [cold, normal] = f.requests;
      assert.equal(cold.url, normal.url);
      assert.equal(cold.method, normal.method);
      assert.equal(cold.redirect, normal.redirect);
      assert.equal(cold.redirect, 'follow');
      for (const name of ['authorization', 'if-none-match', 'if-modified-since']) {
        assert.ok(normal.headers.has(name));
        assert.equal(cold.headers.get(name), normal.headers.get(name));
      }
    } finally { f.close(); }
  });

  it('a competing reservation cannot be replaced by a stale writer', async () => {
    const f = await fixture();
    try {
      f.options.beforeWrite = async () => {
        f.sqlite.prepare('INSERT INTO cold_refresh VALUES (?, ?)').run(
          f.show.id, JSON.stringify({ notified: [f.episodeId('other')] })
        );
      };
      await f.run();
      assert.deepEqual(f.notified(), [f.episodeId('other')]);
      assert.equal(f.sent.length, 0);
    } finally { f.close(); }
  });

  it('checks pending state again when a sync arrives during the request', async () => {
    const f = await fixture();
    try {
      f.respondWith(async () => {
        f.set('global_settings', { gpodder: { ...DEFAULT_GLOBAL_SETTINGS.gpodder, enabled: true } });
        f.pending(pendingFromGPodderActions([remoteAction({ guid: 'g2' })], [], Date.now())[0]);
        return f.feed('g2');
      });
      await f.run();
      assert.equal(f.sent.length, 0);
      assert.equal(f.writes.length, 0);
    } finally { f.close(); }
  });

  function latch() {
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    return { waiting, release };
  }

  it('reserves IDs before native delivery even across a deadline, UI wait and process restart', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = await fixture();
    const entered = latch();
    const finish = latch();
    try {
      const notify = f.boot();
      let reserved = false;
      f.options.schedule = () => {
        reserved = f.notified().includes(f.episodeId('g2'));
        entered.release();
        return finish.waiting;
      };
      const cold = f.run();
      await Promise.race([entered.waiting, cold.then(() => assert.fail('did not reach delivery'))]);
      const warm = notify([f.episode('g2')]);
      t.mock.timers.tick(20_000);
      await cold;
      finish.release();
      await warm;
      f.boot();
      await f.run();
      assert.ok(reserved);
      assert.equal(f.sent.length, 1);
    } finally { finish.release(); f.close(); }
  });

  it('fails closed on a rejected save, and a rejected publish still filters older IDs for the UI', async () => {
    const f = await fixture();
    const entered = latch();
    const finish = latch();
    try {
      const notify = f.boot();
      await f.run();
      f.respondWith(async () => f.feed('g2', 'g3'));
      f.options.beforeWrite = async () => {
        entered.release();
        await finish.waiting;
        throw new Error('busy');
      };
      const cold = f.run();
      await Promise.race([entered.waiting, cold.then(() => assert.fail('did not reach delivery'))]);
      const warm = notify([f.episode('g2', 'Old'), f.episode('g3', 'New')]);
      finish.release();
      await Promise.all([cold, warm]);
      assert.deepEqual(f.sent.map((s) => s.body), ['Same title', 'New']);
      assert.deepEqual(f.notified(), [f.episodeId('g2')]);
    } finally { finish.release(); f.close(); }
  });

  it('keeps the reservation after a rejected schedule', async () => {
    const f = await fixture();
    try {
      const notify = f.boot();
      let calls = 0;
      f.options.schedule = async () => { calls++; throw new Error('uncertain'); };
      await f.run();
      await f.run();
      assert.equal(calls, 1);
      assert.deepEqual(f.notified(), [f.episodeId('g2')]);
      f.options.schedule = async () => {};
      await notify([f.episode('g2', 'Old')]);
      await f.run();
      assert.equal(f.sent.length, 0);
    } finally { f.close(); }
  });

  for (const change of ['mute', 'remove', 'permission', 'resubscribe']) {
    it(`checks ${change} again after waiting, for both Android senders`, async () => {
      const f = await fixture();
      const entered = latch();
      const finish = latch();
      try {
        const notify = f.boot();
        f.options.afterWrite = async () => { entered.release(); await finish.waiting; };
        const cold = f.run();
        await Promise.race([entered.waiting, cold.then(() => assert.fail('did not reach reservation'))]);
        const warm = notify([f.episode('new', 'Different')]);
        // The store changes synchronously, before its SQLite write.
        if (change !== 'permission') f.options.current = false;
        if (change === 'mute') await f.db.upsertPodcast({ ...f.show, settings: DEFAULT_PODCAST_SETTINGS });
        if (change === 'permission') f.options.granted = false;
        if (change === 'remove' || change === 'resubscribe') f.sqlite.exec('DELETE FROM podcasts');
        if (change === 'resubscribe') await f.db.upsertPodcast({ ...f.show, subscribedAt: T0 + 1 });
        finish.release();
        await Promise.all([cold, warm]);
        assert.deepEqual(f.sent, []);
      } finally { finish.release(); f.close(); }
    });
  }

  it('rechecks the live warm subscription generation after permission returns', async () => {
    const f = await fixture();
    try {
      const notify = f.boot();
      f.options.permission = async () => { f.options.current = false; return true; };
      await notify([f.episode('new')]);
      assert.deepEqual(f.sent, []);
    } finally { f.close(); }
  });

  it('skips old schemas without migrating, repairs a missing current table and leaves migration to the UI', async () => {
    const f = await fixture();
    try {
      f.sqlite.exec('DROP TABLE cold_refresh; PRAGMA user_version = 4; UPDATE episodes SET updated_at = added_at');
      await f.run();
      assert.equal(userVersion(f.sqlite), 4);
      assert.equal(f.sqlite.prepare('SELECT updated_at FROM episodes').get()?.updated_at, T0);
      assert.equal(f.requests.length, 0);
      assert.equal(f.writes.length, 0);
      await openPineDatabase(f.sqlite).loadAll();
      assert.equal(userVersion(f.sqlite), 12);
      // A v11 (pre-index-migration) DB is also deferred until UI migrates it to v12.
      f.sqlite.exec('PRAGMA user_version = 11');
      await f.run();
      assert.equal(userVersion(f.sqlite), 11);
      assert.equal(f.requests.length, 0);
      await openPineDatabase(f.sqlite).loadAll();
      assert.equal(userVersion(f.sqlite), 12);
      f.sqlite.exec('DROP TABLE cold_refresh');
      await f.run();
      assert.equal(f.sent.length, 1);
      assert.equal(f.notified().length, 1);
      f.sqlite.exec('DROP TABLE cold_refresh');
      await openPineDatabase(f.sqlite).loadAll();
      assert.deepEqual(f.notified(), []);
    } finally { f.close(); }
  });

  it('defers an oversized backlog and never evicts outstanding IDs when a 512th alert rolls out', async () => {
    const f = await fixture();
    try {
      const ids = Array.from({ length: 512 }, (_, i) => 'episode-' + i);
      f.respondWith(async () => f.feed('extra', ...ids));
      await f.run();
      assert.equal(f.sent.length, 0);
      assert.equal(f.writes.length, 0);
      f.respondWith(async () => f.feed(...ids));
      await f.run();
      assert.equal(f.notified().length, 512);
      f.respondWith(async () => f.feed('extra', ...ids));
      await f.run();
      f.respondWith(async () => f.feed('extra', ...ids.slice(0, 511)));
      await f.run();
      assert.equal(f.sent.length, 1);
      assert.ok(f.notified().includes(f.episodeId(ids[511])));
      await f.db.upsertEpisodesBatch([f.episode(ids[511])]);
      await f.run();
      assert.equal(f.sent.length, 2);
      assert.ok(f.notified().includes(f.episodeId('extra')));
    } finally { f.close(); }
  });

  it('rotates the due order on disk even if six slow feeds exhausted the last budget', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = await fixture();
    try {
      for (let i = 1; i <= 6; i++) {
        await f.db.upsertPodcast({ ...f.show, id: 's' + i, feedUrl: FEED + '?' + i, lastRefreshedAt: i });
      }
      let first = latch();
      let second = latch();
      f.respondWith(() => {
        if (f.requests.length % 6 === 3) first.release();
        if (f.requests.length % 6 === 0) second.release();
        return new Promise<Response>(() => {});
      });
      for (let i = 0; i < 2; i++) {
        f.boot();
        const wake = f.run();
        await Promise.race([first.waiting, wake.then(() => assert.fail('first group did not start'))]);
        t.mock.timers.tick(12_000);
        await Promise.race([second.waiting, wake.then(() => assert.fail('second group did not start'))]);
        t.mock.timers.tick(8_000);
        await wake;
        first = latch();
        second = latch();
      }
      assert.equal(new Set(f.requests.map((r) => r.url)).size, 7);
      assert.equal(f.sent.length, 0);
      assert.equal(f.sqlite.prepare('SELECT SUM(consecutive_errors) AS n FROM podcasts').get()?.n, 0);
    } finally { f.close(); }
  });

  it('ignores the outbox and pending adds even for a subscribed show on the active account', async () => {
    const f = await fixture();
    try {
      f.sqlite.exec("INSERT INTO sync_actions (id, podcast_url, episode_url, action, timestamp) VALUES ('a','p','e','play','t')");
      f.sqlite.prepare("INSERT INTO subscription_deltas VALUES (?,'add',1)").run(FEED);
      const account = { serverUrl: 'https://SYNC.example.com/', username: ' user ' };
      f.set('gpodder_pending_adds', { identity: 'https://sync.example.com|user', urls: [FEED] });
      f.set('global_settings', { gpodder: { ...account, enabled: false } });
      await f.run();
      assert.equal(f.requests.length, 1);
      f.set('global_settings', { gpodder: { ...account, username: 'other', enabled: true } });
      await f.run();
      assert.equal(f.requests.length, 2);
      f.set('global_settings', { gpodder: { ...account, enabled: true } });
      await f.db.upsertPodcast({ ...f.show, id: 'other', feedUrl: FEED + '?other' });
      f.respondWith(async () => f.feed('fresh'));
      await f.run();
      assert.deepEqual(f.requests.slice(2).map((r) => r.url).sort(), [FEED, FEED + '?other']);
      assert.ok(f.notified().includes(f.episodeId('fresh')));
      const adds = f.sqlite.prepare("SELECT value FROM kv_store WHERE key = 'gpodder_pending_adds'").get();
      assert.deepEqual(JSON.parse(String(adds?.value)).urls, [FEED]);
      assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM sync_actions').get()?.n, 1);
      assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM subscription_deltas').get()?.n, 1);
    } finally { f.close(); }
  });

  it('checks a rolling feed despite a missing restore, deferring only the matching episode', async () => {
    const f = await fixture();
    try {
      await f.db.upsertPodcast({ ...f.show, id: 'partial', feedUrl: FEED + '?partial', awaitingFirstEpisodes: true });
      const restore = (guid: string, at = Date.now()) => pendingFromRestoreStates([{
        podcastFeedUrl: FEED, guid, positionMs: 0, isPlayed: true, isStarred: false, bookmarks: [],
      }], at, at)[0];
      f.pending(restore('rolled-off'));
      f.pending(restore('g2'));
      f.sqlite.prepare("INSERT INTO pending_episode_states VALUES ('bad','restore',?,?,'{')").run(FEED, Date.now());
      f.respondWith(async () => f.feed('g2', 'fresh'));
      await f.run();
      assert.deepEqual(f.requests.map((r) => r.url), [FEED]);
      assert.deepEqual(f.notified(), [f.episodeId('fresh')]);
      assert.deepEqual(f.sent, [{ title: 'Show', body: 'Same title' }]);
      f.pending(restore('g2', Date.now() - PENDING_RESTORE_MAX_AGE_MS - 1));
      // A 304 on the mixed response must not hide the now-eligible item.
      f.respondWith(async () => f.requests.at(-1)?.headers.get('if-none-match') === '"cold"'
        ? new Response(null, { status: 304 }) : f.feed('g2', 'fresh'));
      await f.run();
      assert.equal(f.requests[1].headers.has('if-modified-since'), false);
      assert.equal(f.sent.length, 2);
      assert.ok(f.notified().includes(f.episodeId('g2')));
      assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM pending_episode_states').get()?.n, 3);
    } finally { f.close(); }
  });

  it('matches inbound actions by feed and GUID or normalized media URL without hiding other episodes', async () => {
    const f = await fixture();
    try {
      f.set('global_settings', { gpodder: { ...DEFAULT_GLOBAL_SETTINGS.gpodder, enabled: true } });
      const actions = [
        remoteAction({ guid: 'by-guid' }),
        remoteAction({ guid: 'old-guid', episode: 'https://EXAMPLE.com:443/by-url.mp3' }),
        remoteAction({ podcast: FEED + '?other', guid: 'fresh', episode: 'https://example.com/fresh.mp3' }),
      ];
      for (const row of pendingFromGPodderActions(actions, [], Date.now())) f.pending(row);
      f.respondWith(async () => f.feed('by-guid', 'by-url', 'fresh'));
      await f.run();
      assert.deepEqual(f.notified(), [f.episodeId('fresh')]);
      assert.deepEqual(f.sent, [{ title: 'Show', body: 'Same title' }]);
      f.set('global_settings', { gpodder: { enabled: false } });
      await f.run();
      assert.equal(f.sent[1].body, '2 new episodes, including "Same title"');
      assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM pending_episode_states').get()?.n, 3);
    } finally { f.close(); }
  });

  it('ignores expired and over-cap gPodder episode states using the store limits', async () => {
    const f = await fixture();
    try {
      f.set('global_settings', { gpodder: { ...DEFAULT_GLOBAL_SETTINGS.gpodder, enabled: true } });
      const now = Date.now();
      const action = (guid: string, at: number) => pendingFromGPodderActions([remoteAction({ guid })], [], at)[0];
      f.pending(action('expired', now - PENDING_GPODDER_MAX_AGE_MS - 1));
      f.respondWith(async () => f.feed('expired'));
      await f.run();
      assert.deepEqual(f.notified(), [f.episodeId('expired')]);
      f.pending(action('over-cap', now - 1000));
      const unrelated = pendingFromGPodderActions([remoteAction({ podcast: FEED + '?missing' })], [], now)[0];
      for (let i = 0; i < MAX_PENDING_GPODDER_ROWS; i++) f.pending({ ...unrelated, key: 'newer' + i });
      f.respondWith(async () => f.feed('over-cap'));
      await f.run();
      assert.ok(f.notified().includes(f.episodeId('over-cap')));
    } finally { f.close(); }
  });

  it('filters only the affected alert if an action arrives during reservation', async () => {
    const f = await fixture();
    try {
      f.set('global_settings', { gpodder: { ...DEFAULT_GLOBAL_SETTINGS.gpodder, enabled: true } });
      const xml = await f.feed('g2', 'fresh').text();
      f.respondWith(async () => new Response(xml.replace('Same title', 'Pending')));
      f.options.afterWrite = async () => {
        f.pending(pendingFromGPodderActions([remoteAction({ guid: 'g2' })], [], Date.now())[0]);
      };
      await f.run();
      assert.deepEqual(f.sent, [{ title: 'Show', body: 'Same title' }]);
    } finally { f.close(); }
  });

  it('uses the live warm subscription after a restore or retry, regardless of stale SQLite settings or tombstones', async () => {
    const f = await fixture();
    try {
      f.set('sync_tombstones', { unsubscribedFeeds: { [normalizeFeedUrl(FEED)]: T0 + 1 } });
      await f.db.upsertPodcast({ ...f.show, updatedAt: T0 + 2 });
      const notify = f.boot();
      await notify([f.episode('restored', 'Fresh')]);
      assert.deepEqual(f.sent, [{ title: 'Show', body: 'Fresh' }]);
      await f.run();
      assert.equal(f.requests.length, 1, 'active restored subscriptions also get cold checks');
      f.sqlite.exec('UPDATE podcasts SET subscribed_at = 1');
      await notify([f.episode('g2'), f.episode('retry', 'Retry')]);
      assert.equal(f.sent[2].body, 'Retry');
      await f.db.upsertPodcast({ ...f.show, settings: DEFAULT_PODCAST_SETTINGS });
      f.sqlite.exec("UPDATE kv_store SET value = '{'; INSERT OR REPLACE INTO kv_store VALUES ('global_settings','{'),('gpodder_pending_adds','{')");
      await notify([f.episode('a', 'One'), f.episode('b', 'Two')]);
      assert.equal(f.sent[3].body, '2 new episodes, including "One"');
      f.options.current = false;
      await notify([f.episode('c')]);
      assert.equal(f.sent.length, 4);
    } finally { f.close(); }
  });

  it('recovers a broken reservation without overwriting a concurrent repair', async () => {
    const f = await fixture();
    try {
      f.sqlite.prepare("INSERT INTO cold_refresh VALUES (?, 'broken')").run(f.show.id);
      await f.run();
      assert.deepEqual(f.notified(), [f.episodeId('g2')]);
      await f.run();
      assert.equal(f.sent.length, 1);
      f.sqlite.exec(`UPDATE cold_refresh SET state = '{"notified":false}'`);
      await f.boot()([f.episode('warm', 'New')]);
      assert.equal(f.sent[1].body, 'New');
      f.sqlite.exec("UPDATE cold_refresh SET state = '{'");
      const repaired = JSON.stringify({ notified: [f.episodeId('g2')] });
      f.options.beforeWrite = async () => {
        f.sqlite.prepare('UPDATE cold_refresh SET state = ?').run(repaired);
      };
      await f.run();
      assert.equal(f.sent.length, 2);
      assert.deepEqual(f.notified(), [f.episodeId('g2')]);
    } finally { f.close(); }
  });

  it('checks other due feeds after a lost rotation write or a cursor error', async () => {
    const f = await fixture();
    try {
      for (let i = 1; i <= 3; i++) {
        await f.db.upsertPodcast({ ...f.show, id: 's' + i, feedUrl: FEED + '?' + i, lastRefreshedAt: i });
      }
      let writes = 0;
      f.options.beforeWrite = async () => {
        if (++writes === 1) f.sqlite.prepare('UPDATE podcasts SET feed_url = ? WHERE id = ?').run(FEED + '?moved', f.show.id);
        if (writes === 2) throw new Error('cursor busy');
      };
      await f.run();
      assert.deepEqual(f.requests.map((r) => r.url).sort(), [1, 2, 3].map((i) => FEED + '?' + i));
      assert.equal(f.sent.length, 3);
    } finally { f.close(); }
  });

  it('recognizes a deleted download and an Archive download back without matching on titles', async () => {
    const f = await fixture();
    try {
      const key = computeEpisodeKey({ feedUrl: FEED, guid: 'back' });
      await f.db.upsertEpisodesBatch([
        makeEpisode({ id: f.episodeId('deleted'), guid: 'deleted', isPlayed: true, isArchived: true }),
        makeEpisode({ id: 'restored_' + key, guid: 'archived-copy:' + key, mediaUrl: 'file:///back.mp3' }),
      ]);
      f.respondWith(async () => f.feed('back', 'deleted', 'fresh'));
      await f.run();
      assert.deepEqual(f.sent.map((s) => s.body), ['Same title']);
      assert.deepEqual(f.notified(), [f.episodeId('fresh')]);
      // Like main, a warm refresh only suppresses IDs already announced cold.
      await f.boot()([f.episode('back', 'Relisted'), f.episode('fresh')]);
      assert.equal(f.sent[1].body, 'Relisted');
    } finally { f.close(); }
  });

  function noGuidFeed(count: number, title: string, token: number, extra = '') {
    const items = Array.from({ length: count }, (_, i) =>
      '<item><title>' + title + i + '</title><pubDate>Fri, 01 May 2026 00:00:00 GMT</pubDate>' +
      '<enclosure url="https://example.com/' + i + '.mp3?token=' + token + '" type="audio/mpeg"/></item>'
    );
    return '<rss version="2.0"><channel><title>Show</title>' + items.join('') + extra + '</channel></rss>';
  }

  it('refreshes the enclosure digest as tokens rotate and the next title edit keeps one reservation', async () => {
    const f = await fixture();
    try {
      for (const [title, token] of [['Draft', 1], ['Draft', 2], ['Final', 2], ['Final', 3], ['Fixed', 3]] as const) {
        f.respondWith(async () => new Response(noGuidFeed(1, title, token)));
        await f.run();
        assert.equal(f.sent.length, 1);
        assert.equal(f.notified().length, 1);
      }
      const parsed = parsePodcastFeedXml(noGuidFeed(1, 'Fixed', 3), FEED, f.show.id);
      await f.boot()(parsed.episodes, parsed.fallbackGuids);
      assert.equal(f.sent.length, 1);
    } finally { f.close(); }
  });

  it('retires all 512 corrected fallback identities once stored, leaving room for a new alert', async () => {
    const f = await fixture();
    try {
      f.respondWith(async () => new Response(noGuidFeed(512, 'Draft', 1)));
      await f.run();
      assert.equal(f.notified().length, 512);
      const parsed = parsePodcastFeedXml(noGuidFeed(512, 'Final', 1), FEED, f.show.id);
      await f.db.upsertEpisodesBatch(parsed.episodes);
      await f.boot()(parsed.episodes, parsed.fallbackGuids);
      assert.equal(f.sent.length, 1);
      const fresh = '<item><guid>brand-new</guid><title>Fresh</title><enclosure url="https://example.com/new.mp3" type="audio/mpeg"/></item>';
      f.respondWith(async () => new Response(noGuidFeed(512, 'Final', 1, fresh)));
      await f.run();
      assert.deepEqual(f.notified(), [f.episodeId('brand-new')]);
      assert.equal(f.sent[1].body, 'Fresh');
    } finally { f.close(); }
  });

  it('retires absent reservations after a real refresh but preserves different explicit GUIDs on shared media', async () => {
    const f = await fixture();
    try {
      f.respondWith(async () => f.feed('absent', 'present'));
      await f.run();
      await f.db.upsertEpisodesBatch([{ ...f.episode('other'), mediaUrl: 'https://example.com/present.mp3' }]);
      f.respondWith(async () => f.feed('present'));
      await f.run();
      assert.equal(f.notified().length, 2);
      await f.db.upsertPodcast({ ...f.show, lastRefreshedAt: 42 });
      await f.run();
      assert.deepEqual(f.notified(), [f.episodeId('present')]);
      assert.equal(f.sent.length, 1);
    } finally { f.close(); }
  });

  it('keeps GUID-less identity through a title correction, preserving explicit IDs on the same media', async () => {
    const f = await fixture();
    try {
      const media = 'https://example.com/file.mp3?key=private-test';
      const xml = (title: string, guid = '') => '<rss version="2.0"><channel><title>Show</title>' +
        '<item><title>' + title + '</title><guid>' + guid + '</guid>' +
        '<pubDate>Fri, 01 May 2026 00:00:00 GMT</pubDate><enclosure url="' + media + '" type="audio/mpeg"/></item></channel></rss>';
      f.respondWith(async () => new Response(xml('Original')));
      await f.run();
      const notify = f.boot();
      f.respondWith(async () => new Response(xml('Correction')));
      await f.run();
      const parsed = parsePodcastFeedXml(xml('Correction'), FEED, f.show.id);
      await notify(parsed.episodes, parsed.fallbackGuids);
      const atom = '<feed><title>Show</title><entry><title>Another edit</title>' +
        '<updated>2026-05-01T00:00:00Z</updated><link rel="enclosure" href="' + media + '" type="audio/mpeg"/></entry></feed>';
      const atomResult = parsePodcastFeedXml(atom, FEED, f.show.id);
      assert.equal(atomResult.episodes.length, 1);
      await notify(atomResult.episodes, atomResult.fallbackGuids);
      assert.equal(f.sent.length, 1);
      const raw = f.sqlite.prepare('SELECT state FROM cold_refresh').get()?.state;
      assert.ok(!String(raw).includes('private-test'));
      f.respondWith(async () => new Response(xml('Distinct', 'author-id')));
      await f.run();
      assert.deepEqual(f.sent.map((s) => s.body), ['Original', 'Distinct']);
    } finally { f.close(); }
  });

  it('aborts a slow GET before the overall deadline without backoff or a late alert', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = await fixture();
    try {
      let signal!: () => void;
      const fetching = new Promise<void>((resolve) => { signal = resolve; });
      let complete!: (response: Response) => void;
      const late = new Promise<Response>((resolve) => { complete = resolve; });
      f.respondWith(() => { signal(); return late; });
      const wake = f.run();
      await fetching;
      t.mock.timers.tick(12_000);
      assert.ok(f.requests[0].signal.aborted);
      await wake;
      complete(f.feed('g2'));
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(f.writes.length, 0);
      assert.equal(f.sent.length, 0);
    } finally { f.close(); }
  });

  it('bounds a stuck native call, ignores its late completion and lets the next wake run', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = await fixture();
    try {
      f.settings(30, true);
      let signal!: () => void;
      const ready = new Promise<void>((resolve) => { signal = resolve; });
      const network = f.options.network;
      let resume!: (state: Awaited<ReturnType<typeof network>>) => void;
      const stalled = new Promise<Awaited<ReturnType<typeof network>>>((resolve) => { resume = resolve; });
      f.options.network = () => { signal(); return stalled; };
      const wake = f.run();
      await ready;
      t.mock.timers.tick(20_000);
      await wake;
      resume(await network());
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(f.requests.length, 0);
      assert.equal(f.writes.length, 0);
      f.options.network = network;
      await f.run();
      assert.equal(f.sent.length, 1);
    } finally { f.close(); }
  });
});

/** The v5 layout: rows are written, then the additions from v6 through v12 are taken away again. */
async function createV5Database(
  sqlite: DatabaseSync,
  seed: (db: PineDatabaseUnderTest) => Promise<void>
): Promise<void> {
  const db = openPineDatabase(sqlite);
  await db.loadAll();
  await seed(db);
  sqlite.exec(`
    DROP TABLE cold_refresh;
    ALTER TABLE episodes DROP COLUMN listener_touched_at;
    ALTER TABLE episodes DROP COLUMN content_links_json;
    ALTER TABLE podcasts DROP COLUMN peer_subscribed_at;
    ALTER TABLE podcasts DROP COLUMN awaiting_first_episodes;
    ALTER TABLE episodes DROP COLUMN chapters_source_json;
    ALTER TABLE podcasts DROP COLUMN not_subscribed;
    PRAGMA user_version = 5;
  `);
}

const userVersion = (sqlite: DatabaseSync) =>
  Number((sqlite.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);

describe('Schema v6–v12: queue touch, peer subscribe time, content links, cold alerts, chapter sources, hidden shows, and indexes', () => {
  it('a fresh database starts at v12 with not_subscribed and all perf indexes', async () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      await openPineDatabase(sqlite).loadAll();
      assert.equal(userVersion(sqlite), 12);
      const podCols = (
        sqlite.prepare('PRAGMA table_info(podcasts)').all() as { name: string }[]
      ).map((c) => c.name);
      assert.ok(podCols.includes('not_subscribed'));
      const podPubCols = (
        sqlite.prepare('PRAGMA index_info(idx_episodes_podcast_pub)').all() as { name: string }[]
      ).map((c) => c.name);
      assert.deepEqual(podPubCols, ['podcast_id', 'pub_date', 'added_at']);
      const indexNames = (
        sqlite
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
          .all() as { name: string }[]
      ).map((r) => r.name);
      assert.ok(indexNames.includes('idx_episodes_pub_added'));
      assert.ok(indexNames.includes('idx_pending_episode_states_feed_url'));
      assert.ok(indexNames.includes('idx_sync_actions_synced_ts'));
      assert.ok(indexNames.includes('idx_diagnostic_logs_ts'));
    } finally {
      sqlite.close();
    }
  });

  it('a v5 database upgrades in place to v12, keeping every row', async () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      await createV5Database(sqlite, async (v5) => {
        await v5.upsertPodcast(makePodcast());
        await v5.upsertEpisodesBatch([makeEpisode({ isStarred: true, updatedAt: T0 + 5 })]);
      });
      const loaded = await openPineDatabase(sqlite).loadAll();
      assert.equal(userVersion(sqlite), 12);
      assert.equal(loaded.podcasts[0].subscribedAt, T0);
      assert.equal(loaded.podcasts[0].peerSubscribedAt, undefined);
      assert.equal(loaded.podcasts[0].notSubscribed, undefined);
      // A row from an older build is not marked, so it refreshes normally.
      assert.equal(loaded.podcasts[0].awaitingFirstEpisodes, undefined);
      assert.equal(loaded.episodes[0].isStarred, true);
      assert.equal(loaded.episodes[0].updatedAt, T0 + 5);
      assert.equal(loaded.episodes[0].listenerTouchedAt, undefined);
      assert.equal(loaded.episodes[0].contentLinks, undefined);
      assert.equal(loaded.episodes[0].chaptersSource, undefined);
    } finally {
      sqlite.close();
    }
  });

  it('a migration cut short after its column was added runs again cleanly', async () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      await openPineDatabase(sqlite).loadAll();
      sqlite.exec('PRAGMA user_version = 5;');
      await openPineDatabase(sqlite).loadAll();
      assert.equal(userVersion(sqlite), 12);
    } finally {
      sqlite.close();
    }
  });

  it('v10 -> v12 migration adds not_subscribed, adds missing indexes, widens idx_episodes_podcast_pub, and mapEpisodeRow fast-paths empty JSON arrays', async () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      const db = openPineDatabase(sqlite);
      await db.loadAll();
      await db.upsertPodcast(makePodcast());
      await db.upsertEpisodesBatch([
        makeEpisode({ id: 'ep_empty', chapters: [], bookmarks: [] }),
        makeEpisode({
          id: 'ep_rich',
          chapters: [{ id: 'ch_1', startMs: 0, title: 'Intro' }],
          bookmarks: [{ id: 'bm_1', episodeId: 'ep_rich', positionMs: 5000, note: 'Note', createdAt: T0 }],
        }),
      ]);

      // Simulate an existing v10 database (no not_subscribed, old 2-column idx_episodes_podcast_pub, no v12 indexes)
      sqlite.exec(`
        ALTER TABLE podcasts DROP COLUMN not_subscribed;
        DROP INDEX IF EXISTS idx_episodes_podcast_pub;
        DROP INDEX IF EXISTS idx_episodes_pub_added;
        DROP INDEX IF EXISTS idx_pending_episode_states_feed_url;
        DROP INDEX IF EXISTS idx_sync_actions_synced_ts;
        DROP INDEX IF EXISTS idx_diagnostic_logs_ts;
        CREATE INDEX idx_episodes_podcast_pub ON episodes(podcast_id, pub_date DESC);
        PRAGMA user_version = 10;
      `);

      // Re-open to trigger v10 -> v11 -> v12 migration
      const upgraded = await openPineDatabase(sqlite).loadAll();
      assert.equal(userVersion(sqlite), 12);
      const podCols = (
        sqlite.prepare('PRAGMA table_info(podcasts)').all() as { name: string }[]
      ).map((c) => c.name);
      assert.ok(podCols.includes('not_subscribed'));
      assert.equal(upgraded.podcasts[0].notSubscribed, undefined);

      const indexNames = (
        sqlite
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
          .all() as { name: string }[]
      ).map((r) => r.name);
      assert.ok(indexNames.includes('idx_episodes_podcast_pub'));
      assert.ok(indexNames.includes('idx_episodes_pub_added'));
      assert.ok(indexNames.includes('idx_pending_episode_states_feed_url'));
      assert.ok(indexNames.includes('idx_sync_actions_synced_ts'));
      assert.ok(indexNames.includes('idx_diagnostic_logs_ts'));

      const podPubCols = (
        sqlite.prepare('PRAGMA index_info(idx_episodes_podcast_pub)').all() as { name: string }[]
      ).map((c) => c.name);
      assert.deepEqual(podPubCols, ['podcast_id', 'pub_date', 'added_at']);

      const plan = (sql: string) =>
        (sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[])
          .map((r) => r.detail)
          .join(' | ');
      assert.match(
        plan('SELECT * FROM episodes ORDER BY pub_date DESC, added_at DESC'),
        /idx_episodes_pub_added/
      );
      assert.match(
        plan('SELECT id, guid, media_url FROM episodes WHERE podcast_id = ? ORDER BY pub_date DESC, added_at DESC'),
        /idx_episodes_podcast_pub/
      );
      assert.match(
        plan('SELECT 1 FROM pending_episode_states WHERE feed_url = ? LIMIT 1'),
        /idx_pending_episode_states_feed_url/
      );
      assert.match(
        plan('SELECT * FROM sync_actions WHERE synced = 0 ORDER BY timestamp ASC, rowid ASC'),
        /idx_sync_actions_synced_ts/
      );
      assert.match(
        plan('SELECT * FROM diagnostic_logs ORDER BY timestamp DESC LIMIT 200'),
        /idx_diagnostic_logs_ts/
      );

      // Verify empty vs non-empty chapters/bookmarks load identically
      const emptyEp = upgraded.episodes.find((e) => e.id === 'ep_empty')!;
      const richEp = upgraded.episodes.find((e) => e.id === 'ep_rich')!;
      assert.deepEqual(emptyEp.chapters, []);
      assert.deepEqual(emptyEp.bookmarks, []);
      assert.equal(richEp.chapters.length, 1);
      assert.equal(richEp.chapters[0].title, 'Intro');
      assert.equal(richEp.bookmarks.length, 1);
      assert.equal(richEp.bookmarks[0].note, 'Note');
    } finally {
      sqlite.close();
    }
  });

  it('v11 -> v12 migration preserves not_subscribed rows and builds widened + new indexes', async () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      const db = openPineDatabase(sqlite);
      await db.loadAll();
      await db.upsertPodcast(makePodcast({ id: 'pod_hidden', feedUrl: 'https://hidden.example/rss', notSubscribed: true }));
      await db.upsertPodcast(makePodcast({ id: 'pod_sub', feedUrl: 'https://sub.example/rss' }));

      // Simulate a main v11 install that already has podcasts.not_subscribed but old 2-col index and no v12 indexes
      sqlite.exec(`
        DROP INDEX IF EXISTS idx_episodes_podcast_pub;
        DROP INDEX IF EXISTS idx_episodes_pub_added;
        DROP INDEX IF EXISTS idx_pending_episode_states_feed_url;
        DROP INDEX IF EXISTS idx_sync_actions_synced_ts;
        DROP INDEX IF EXISTS idx_diagnostic_logs_ts;
        CREATE INDEX idx_episodes_podcast_pub ON episodes(podcast_id, pub_date DESC);
        PRAGMA user_version = 11;
      `);

      const upgraded = await openPineDatabase(sqlite).loadAll();
      assert.equal(userVersion(sqlite), 12);
      assert.equal(upgraded.podcasts.find((p) => p.id === 'pod_hidden')?.notSubscribed, true);
      assert.equal(upgraded.podcasts.find((p) => p.id === 'pod_sub')?.notSubscribed, undefined);

      const podPubCols = (
        sqlite.prepare('PRAGMA index_info(idx_episodes_podcast_pub)').all() as { name: string }[]
      ).map((c) => c.name);
      assert.deepEqual(podPubCols, ['podcast_id', 'pub_date', 'added_at']);

      const indexNames = (
        sqlite
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
          .all() as { name: string }[]
      ).map((r) => r.name);
      assert.ok(indexNames.includes('idx_episodes_pub_added'));
      assert.ok(indexNames.includes('idx_pending_episode_states_feed_url'));
      assert.ok(indexNames.includes('idx_sync_actions_synced_ts'));
      assert.ok(indexNames.includes('idx_diagnostic_logs_ts'));
    } finally {
      sqlite.close();
    }
  });

  for (const id of ['psc_0_0', 'note_0_0']) {
    it('clears dropped publisher chapters in SQLite and memory for ' + id, async () => {
      const sqlite = new DatabaseSync(':memory:');
      try {
        const db = openPineDatabase(sqlite);
        await db.upsertPodcast(makePodcast());
        const saved = makeEpisode({ chapters: [{ id, title: 'Old', startMs: 0 }] });
        const fresh = makeEpisode();
        await db.upsertEpisode(saved);
        await db.upsertRefreshedEpisodesBatch([fresh]);
        assert.deepEqual((await db.loadAll()).episodes[0].chapters, []);
        assert.deepEqual(refreshedFeedFields(saved, fresh).chapters, []);
        await db.upsertRefreshedEpisodesBatch([saved]);
        assert.deepEqual((await db.loadAll()).episodes[0].chapters, saved.chapters);
      } finally { sqlite.close(); }
    });
  }

  it('chapter final – a late response to A cannot mark replacement URL B current on disk', async () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      const db = openPineDatabase(sqlite);
      await db.upsertPodcast(makePodcast());
      const a = makeEpisode({ chaptersUrl: 'https://example.org/a' });
      const b = { ...a, chaptersUrl: 'https://example.org/b' };
      await db.upsertEpisode(a);
      await db.upsertRefreshedEpisodesBatch([b]);
      const list = [{ id: 'p20_0', title: 'Offline copy', startMs: 0 }];
      await db.updateEpisodeChapters(a.id, list, { kind: 'json' }, [], a.chaptersUrl);
      const stored = (await db.loadAll()).episodes[0];
      assert.deepEqual(stored.chapters, list);
      assert.deepEqual(stored.chaptersSource, { kind: 'json', needsRefresh: true });
    } finally { sqlite.close(); }
  });

  it('chapter final – a rotating enclosure token keeps the recording duration and timestamps', async () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      const db = openPineDatabase(sqlite);
      await db.upsertPodcast(makePodcast());
      const ep = makeEpisode({ mediaUrl: 'https://cdn.example.org/a.mp3?t=1', durationMs: 3600000,
        description: '00:00 Intro\n10:00 Interview', downloadStatus: 'downloaded', localFileUri: 'file:///local.mp3' });
      const next = { ...ep, mediaUrl: 'https://cdn.example.org/a.mp3?t=2', durationMs: 300000 };
      await db.upsertEpisode(ep);
      await db.upsertRefreshedEpisodesBatch([next], { keepDownloadStateIds: new Set([ep.id]) });
      for (const saved of [(await db.loadAll()).episodes[0], refreshedFeedFields(ep, next)]) {
        assert.deepEqual(saved.chapters.map(c => c.title), ['Intro', 'Interview']);
        assert.equal(saved.durationMs, 3600000);
      }
    } finally { sqlite.close(); }
  });

  it('chapter final – a shorter stored duration never truncates a valid new list', () => {
    const incoming = makeEpisode({ durationMs: 3600000,
      description: '00:00 Intro\n01:00 Sponsor\n10:00 Interview',
      chapters: [0, 60000, 600000].map((startMs, i) => ({ id: 'note_' + i, startMs, title: 'Part' })) });
    assert.equal(refreshedFeedFields({ ...incoming, durationMs: 300000 }, incoming).chapters.length, 3);
  });

  it('chapter review uses the retained duration for unchanged show-notes timestamps', async () => {
    const parse = (seconds: number) => parsePodcastFeedXml(
      '<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel><title>Show</title>' +
      '<item><guid>one</guid><title>One</title><description>00:00 Intro\n10:00 Interview</description>' +
      '<itunes:duration>' + seconds + '</itunes:duration><enclosure url="https://example.org/x.mp3" type="audio/mpeg"/>' +
      '</item></channel></rss>', FEED);
    const old = parse(3600);
    const saved = old.episodes[0];
    const incoming = parse(300).episodes[0];
    assert.equal(saved.chapters.length, 2);
    assert.equal(incoming.chapters.length, 0);
    const sqlite = new DatabaseSync(':memory:');
    try {
      const db = openPineDatabase(sqlite);
      await db.upsertPodcast(old.podcast);
      await db.upsertEpisode(saved);
      await db.upsertRefreshedEpisodesBatch([incoming]);
      assert.deepEqual((await db.loadAll()).episodes[0].chapters, saved.chapters);
      assert.deepEqual(refreshedFeedFields(saved, incoming).chapters, saved.chapters);
      await db.upsertRefreshedEpisodesBatch([{ ...incoming, description: 'No times now' }]);
      assert.deepEqual((await db.loadAll()).episodes[0].chapters, []);
    } finally { sqlite.close(); }
  });

  it('chapter review keeps and tags untagged JSON chapters across URL rotations', async () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      const db = openPineDatabase(sqlite);
      await db.upsertPodcast(makePodcast());
      const saved = makeEpisode({
        chaptersUrl: 'https://example.org/chapters.json',
        chapters: [{ id: 'p20_1_0', title: 'Legacy', startMs: 0 }],
      });
      await db.upsertEpisode(saved);
      for (const chaptersUrl of ['https://example.org/chapters.json?token=new', 'https://cdn.example/other', undefined]) {
        const fresh = makeEpisode({ chaptersUrl });
        const expected = saved.chapters;
        await db.upsertRefreshedEpisodesBatch([fresh]);
        assert.deepEqual((await db.loadAll()).episodes[0].chapters, expected);
        assert.deepEqual(refreshedFeedFields(saved, fresh).chapters, expected);
        assert.equal((await db.loadAll()).episodes[0].chaptersSource?.kind, 'json');
        assert.equal(refreshedFeedFields(saved, fresh).chaptersSource?.kind, 'json');
      }
    } finally { sqlite.close(); }
  });

  it('retains fetched JSON chapters through a refresh and gives a new inline list ownership', async () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      const db = openPineDatabase(sqlite);
      await db.upsertPodcast(makePodcast());
      const ep = makeEpisode();
      const chapters = [{ id: 'p20_0_0', title: 'External', startMs: 0 }];
      const source = { kind: 'json' } as const;
      await db.upsertEpisode(ep);
      await db.updateEpisodeChapters(ep.id, chapters, source, []);
      await db.upsertRefreshedEpisodesBatch([{ ...ep, title: 'New' }]);
      const saved = (await db.loadAll()).episodes[0];
      assert.deepEqual(saved.chapters, chapters);
      assert.deepEqual(saved.chaptersSource, source);
      assert.deepEqual(refreshedFeedFields(saved, ep).chapters, chapters);
      await db.upsertRefreshedEpisodesBatch([{ ...ep, chapters: [{ ...chapters[0], id: 'psc_0_0' }] }]);
      assert.equal((await db.loadAll()).episodes[0].chaptersSource, undefined);
      await db.upsertRefreshedEpisodesBatch([ep]);
      assert.deepEqual((await db.loadAll()).episodes[0].chapters, []);
    } finally { sqlite.close(); }
  });

  it('chapter cutoff keeps a longer playing duration in SQLite before the next position write', async () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      const db = openPineDatabase(sqlite);
      await db.upsertPodcast(makePodcast());
      const old = makeEpisode({ durationMs: 300000 });
      await db.upsertEpisode(old);
      await db.upsertRefreshedEpisodesBatch([{ ...old, durationMs: 3600000 }], { playingEpisodeId: old.id });
      assert.equal((await db.loadAll()).episodes[0].durationMs, 3600000);
    } finally { sqlite.close(); }
  });

  for (const single of [true, false]) {
    it('chapter cutoff keeps the source paired with the list on ' + (single ? 'single' : 'batch') + ' conflict', async () => {
      const sqlite = new DatabaseSync(':memory:');
      try {
        const db = openPineDatabase(sqlite);
        await db.upsertPodcast(makePodcast());
        const save = (ep: Episode) => single ? db.upsertEpisode(ep) : db.upsertEpisodesBatch([ep]);
        const source = async () => (await db.loadAll()).episodes[0].chaptersSource;
        await save(makeEpisode());
        const ep = makeEpisode({ chapters: [{ id: 'id3:chp', title: 'First', startMs: 0 }],
          chaptersSource: { kind: 'file', uri: 'file:///chapter.mp3', sizeBytes: 42, partial: true } });
        await save(ep);
        assert.deepEqual(await source(), ep.chaptersSource);
        await save({ ...ep, chaptersSource: undefined });
        assert.deepEqual(await source(), ep.chaptersSource);
        const fresh = { ...ep, chaptersSource: { kind: 'json' as const, needsRefresh: true as const } };
        await save(fresh);
        assert.deepEqual(await source(), fresh.chaptersSource);
        await save(makeEpisode());
        assert.deepEqual(await source(), fresh.chaptersSource);
        await save(makeEpisode({ chapters: [{ id: 'note_1', title: 'Feed', startMs: 0 }] }));
        assert.equal(await source(), undefined);
      } finally { sqlite.close(); }
    });
  }

  it('keeps the chapter source on the first full insert and across an empty refresh', async () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      const db = openPineDatabase(sqlite);
      await db.upsertPodcast(makePodcast());
      const ep = makeEpisode({ chapters: [{ id: 'id3:1', startMs: 0, title: 'Embedded' }],
        chaptersSource: { kind: 'file', uri: 'file:///chapter.mp3', sizeBytes: 42 } });
      await db.upsertEpisodesBatch([ep]);
      await db.upsertRefreshedEpisodesBatch([makeEpisode({ title: 'Edited' })]);
      assert.deepEqual((await db.loadAll()).episodes[0].chaptersSource, ep.chaptersSource);
    } finally { sqlite.close(); }
  });

  it('keeps embedded chapters through empty single, batch and refresh writes and prefers feed chapters', async () => {
    const sqlite = new DatabaseSync(':memory:');
    const embedded = [{ id: 'id3:chp0', startMs: 0, title: 'Intro' }];
    const feed = [{ id: 'psc_0', startMs: 50, title: 'Publisher' }];
    const ep = makeEpisode({ chapters: [] });
    const db = openPineDatabase(sqlite);
    const stored = async () => (await db.loadAll()).episodes[0].chapters;
    try {
      await db.loadAll();
      await db.upsertPodcast(makePodcast());
      await db.upsertEpisode(ep);
      await db.updateEpisodeChapters(ep.id, embedded, undefined, []);
      await db.upsertEpisode(ep);
      assert.deepEqual(await stored(), embedded);
      await db.upsertEpisodesBatch([ep]);
      assert.deepEqual(await stored(), embedded);
      await db.upsertRefreshedEpisodesBatch([{ ...ep, title: 'Edited' }]);
      assert.deepEqual(await stored(), embedded);
      await db.upsertRefreshedEpisodesBatch([{ ...ep, chapters: feed }]);
      await db.updateEpisodeChapters(ep.id, embedded, undefined, []);
      assert.deepEqual(await stored(), feed);
    } finally { sqlite.close(); }
  });

  it('keeps the audio source with its embedded chapters and drops it when other chapters replace them', async () => {
    const sqlite = new DatabaseSync(':memory:');
    const embedded = [{ id: 'id3:chp0', startMs: 0, title: 'Intro' }];
    const source = { kind: 'file' as const, uri: 'file:///d/ep.mp3', sizeBytes: 1234, downloadedAt: T0 };
    const ep = makeEpisode({ chapters: [] });
    const db = openPineDatabase(sqlite);
    const stored = async () => (await db.loadAll()).episodes[0];
    try {
      await db.loadAll();
      await db.upsertPodcast(makePodcast());
      await db.upsertEpisode(ep);
      await db.updateEpisodeChapters(ep.id, embedded, source, []);
      assert.deepEqual((await stored()).chaptersSource, source);
      // User-state writes of the live episode and empty feed parses keep it.
      await db.upsertEpisode({ ...ep, chapters: embedded, isStarred: true });
      await db.upsertEpisodesBatch([{ ...ep, chapters: embedded }]);
      await db.upsertRefreshedEpisodesBatch([{ ...ep, title: 'Edited' }]);
      assert.deepEqual((await stored()).chaptersSource, source);
      const partial = { ...source, downloadedAt: T0 + 1, partial: true as const };
      await db.updateEpisodeChapters(ep.id, embedded, partial, embedded);
      assert.deepEqual((await stored()).chaptersSource, partial);
      // Chapters from anywhere else say nothing of an audio source.
      await db.upsertRefreshedEpisodesBatch([{ ...ep, chapters: [{ id: 'psc_0', startMs: 50, title: 'Publisher' }] }]);
      assert.equal((await stored()).chaptersSource, undefined);
      sqlite.exec(`UPDATE episodes SET chapters_source_json = '{"kind":"file","uri":3}'`);
      assert.equal((await stored()).chaptersSource, undefined);
    } finally { sqlite.close(); }
  });

  it('content links survive every episode write and a feed refresh can change them', async () => {
    const sqlite = new DatabaseSync(':memory:');
    const links = [{ href: 'https://youtu.be/dQw4w9WgXcQ', label: 'Watch on YouTube 🌲' }];
    const stored = async (db: PineDatabaseUnderTest) => (await db.loadAll()).episodes[0].contentLinks;
    try {
      const db = openPineDatabase(sqlite);
      await db.loadAll();
      await db.upsertPodcast(makePodcast());
      await db.upsertEpisodesBatch([makeEpisode({ contentLinks: links })]);
      assert.deepEqual(await stored(db), links);
      await db.updateEpisodeUserStatesBatch([makeEpisode({ isStarred: true, updatedAt: T0 + 30 })]);
      assert.deepEqual(await stored(db), links);
      const moved = [{ href: 'https://open.spotify.com/episode/4rOoJ6Egrf8K2IrywzwOMk' }];
      await db.upsertRefreshedEpisodesBatch([makeEpisode({ contentLinks: moved })]);
      assert.deepEqual(await stored(db), moved);
      await db.upsertRefreshedEpisodesBatch([makeEpisode({ contentLinks: undefined })]);
      assert.equal(await stored(db), undefined);
    } finally {
      sqlite.close();
    }
  });

  it('a refresh without the alternate video clears it, in the store merge and in SQLite (final check F6)', async () => {
    const item = (alternate: string) => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0">
  <channel><title>Show</title>
    <item>
      <guid>g1</guid><title>Episode</title>
      <enclosure url="https://cdn.example.com/ep1.mp3" type="audio/mpeg" length="1" />
      <podcast:alternateEnclosure type="video/mp4"><podcast:source uri="${alternate}" /></podcast:alternateEnclosure>
    </item>
  </channel>
</rss>`;
    const parse = (xml: string) => parsePodcastFeedXml(xml, 'https://feeds.example.com/show.xml').episodes[0];
    // The publisher replaces its MP4 with a YouTube page; today's parse makes that a content link.
    const before = parse(item('https://cdn.example.com/ep1.mp4'));
    const after = parse(item('https://www.youtube.com/watch?v=dQw4w9WgXcQ'));
    assert.equal(before.alternateMediaUrl, 'https://cdn.example.com/ep1.mp4');
    assert.equal(after.alternateMediaUrl, undefined);

    const stored = makeEpisode({ ...before, id: 'ep_1', podcastId: 'pod_1', durationMs: 60 * 60_000 });
    const merged: Episode = { ...stored, ...after, ...refreshedFeedFields(stored, { ...stored, ...after }), id: 'ep_1', podcastId: 'pod_1' };
    assert.equal(merged.alternateMediaUrl, undefined, 'the store merge drops the old MP4');
    assert.equal(merged.durationMs, 60 * 60_000, 'and keeps what the refresh lacks');

    const sqlite = new DatabaseSync(':memory:');
    try {
      const db = openPineDatabase(sqlite);
      await db.loadAll();
      await db.upsertPodcast(makePodcast());
      await db.upsertEpisodesBatch([stored]);
      await db.upsertRefreshedEpisodesBatch([merged]);
      const loaded = (await db.loadAll()).episodes[0];
      assert.equal(loaded.alternateMediaUrl, undefined);
      assert.equal(loaded.alternateMediaType, undefined);
      assert.equal(findEpisodeVideoSources(loaded)[0]?.kind, 'youtube', 'Watch Video opens the new video');

      // The publisher drops the video and changes nothing else: the write is not skipped as unchanged.
      await db.upsertEpisodesBatch([stored]);
      const dropped: Episode = { ...stored, ...refreshedFeedFields(stored, { ...stored, alternateMediaUrl: undefined, alternateMediaType: undefined, alternateMimeType: undefined }) };
      await db.upsertRefreshedEpisodesBatch([dropped]);
      assert.equal((await db.loadAll()).episodes[0].alternateMediaUrl, undefined);
    } finally {
      sqlite.close();
    }
  });

  it('no upsert or user-state write clears the queue touch or the peer subscribe time', async () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      const db = openPineDatabase(sqlite);
      await db.loadAll();
      await db.upsertPodcast(makePodcast());
      await db.upsertEpisodesBatch([makeEpisode()]);
      await db.markEpisodeListenerTouched('ep_1', T0 + 10);
      await db.patchPodcastPeerSubscribedAt('pod_1', T0 + 500);
      await db.patchPodcastPeerSubscribedAt('pod_1', T0 + 400);
      await db.upsertPodcast(makePodcast({ title: 'Renamed', updatedAt: T0 + 20 }));
      await db.upsertEpisodesBatch([makeEpisode({ title: 'Edited' })]);
      await db.upsertRefreshedEpisodesBatch([makeEpisode({ title: 'Refreshed' })]);
      await db.updateEpisodeUserStatesBatch([makeEpisode({ isPlayed: true, updatedAt: T0 + 30 })]);
      const { podcasts, episodes } = await db.loadAll();
      assert.equal(podcasts[0].subscribedAt, T0);
      assert.equal(podcasts[0].peerSubscribedAt, T0 + 500);
      assert.equal(episodes[0].listenerTouchedAt, T0 + 10);
      assert.equal(episodes[0].updatedAt, T0 + 30);
    } finally {
      sqlite.close();
    }
  });

  it('a new show row stores its peer time in the insert; a later upsert never moves it', async () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      const db = openPineDatabase(sqlite);
      await db.loadAll();
      await db.upsertPodcast(makePodcast({ subscribedAt: T0 - 60_000, peerSubscribedAt: T0 }));
      await db.upsertPodcast(makePodcast({ subscribedAt: T0 + 9, peerSubscribedAt: T0 + 9 }));
      const [stored] = (await db.loadAll()).podcasts;
      assert.equal(stored.subscribedAt, T0 - 60_000);
      assert.equal(stored.peerSubscribedAt, T0);
    } finally {
      sqlite.close();
    }
  });

  it('a row saved without its episodes stays marked until an episode write stores them', async () => {
    const sqlite = new DatabaseSync(':memory:');
    const marked = async (db: PineDatabaseUnderTest, id: string) =>
      (await db.loadAll()).podcasts.find((p) => p.id === id)?.awaitingFirstEpisodes === true;
    try {
      const db = openPineDatabase(sqlite);
      await db.loadAll();
      // An interrupted subscribe: the marked row lands, its episode write never does.
      const cut = makePodcast({ id: 'cut', feedUrl: 'https://cut.example/feed' });
      await db.upsertPodcast({ ...cut, awaitingFirstEpisodes: true });
      assert.equal(await marked(db, 'cut'), true);
      // A later write of the record never clears or sets the mark; only the episode write does.
      await db.upsertPodcast({ ...cut, title: 'Renamed' });
      assert.equal(await marked(db, 'cut'), true);
      await db.upsertRefreshedEpisodesBatch([makeEpisode({ podcastId: 'cut' })], {
        firstStoreOf: 'cut',
      });
      assert.equal(await marked(db, 'cut'), false);
      await db.upsertPodcast({ ...cut, awaitingFirstEpisodes: true });
      assert.equal(await marked(db, 'cut'), false);
      // An empty feed still ends the wait: the subscribe's fetch succeeded.
      const empty = makePodcast({ id: 'empty', feedUrl: 'https://empty.example/feed' });
      await db.upsertPodcast({ ...empty, awaitingFirstEpisodes: true });
      await db.upsertEpisodesBatch([], { firstStoreOf: 'empty' });
      assert.equal(await marked(db, 'empty'), false);
      // So does a refresh whose successful fetch lists none.
      const restored = makePodcast({ id: 'restored', feedUrl: 'https://restored.example/feed' });
      await db.upsertPodcast({ ...restored, awaitingFirstEpisodes: true });
      await db.upsertRefreshedEpisodesBatch([], { firstStoreOf: 'restored' });
      assert.equal(await marked(db, 'restored'), false);
      // A row from an older build has no mark.
      await db.upsertPodcast(makePodcast({ id: 'legacy', feedUrl: 'https://legacy.example/feed' }));
      assert.equal(await marked(db, 'legacy'), false);
    } finally {
      sqlite.close();
    }
  });

  it('pending gPodder adds keep their anchors and still read the URL-only format', async () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      const db = openPineDatabase(sqlite);
      await db.loadAll();
      const feed = 'https://a.example/feed';
      sqlite
        .prepare('INSERT OR REPLACE INTO kv_store (key, value) VALUES (?, ?)')
        .run('gpodder_pending_adds', JSON.stringify({ identity: 'id', urls: [feed] }));
      assert.deepEqual(await db.loadGPodderPendingAdds('id'), [{ feedUrl: feed }]);
      const add = { feedUrl: feed, backlogAnchor: T0 };
      await db.saveGPodderPendingAdds('id', [add]);
      assert.deepEqual(await db.loadGPodderPendingAdds('id'), [add]);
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

    // GLM L-3: setSleepTimer resets both chapterSleepArmed and chapterSleepBoundaryMs
    const sleepTimerStart = storeSrc.indexOf('setSleepTimer: (mode) => {');
    assert.ok(sleepTimerStart !== -1, 'setSleepTimer must exist in usePineStore.ts');
    const sleepTimerSlice = storeSrc.slice(sleepTimerStart, sleepTimerStart + 700);
    assert.ok(sleepTimerSlice.includes('chapterSleepArmed = false;'), 'setSleepTimer resets chapterSleepArmed');
    assert.ok(
      sleepTimerSlice.includes('chapterSleepBoundaryMs = undefined;'),
      'setSleepTimer resets chapterSleepBoundaryMs'
    );

    // DeepSeek L2: trySwitchCurrentToLocalFile guards re-entrant loadAndPlay calls with localSwitchInFlight
    const switchStart = storeSrc.indexOf('const trySwitchCurrentToLocalFile = async');
    assert.ok(switchStart !== -1, 'trySwitchCurrentToLocalFile must exist');
    const switchEnd = storeSrc.indexOf('const recordQueueEdit =', switchStart);
    assert.ok(switchEnd > switchStart);
    const switchSlice = storeSrc.slice(switchStart, switchEnd);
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
        'expo-file-system/legacy': { getFreeDiskStorageAsync: async () => 0 },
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

describe('Free space: downloadManager announces every change to its files (free-space final review)', () => {
  const COALESCE_MS = 250;
  const MEDIA_DIR = 'file:///doc/pine_media';
  const DOWNLOADED_BYTES = 40_000_000;

  interface StorageWatchingDownloadManager {
    onStorageChanged: (listener: () => void) => () => void;
    cancelEpisodeDownload: (episodeId: string) => void;
    deleteLocalMediaFile: (localFileUri?: string) => void;
    downloadEpisodeMedia: (
      episode: Record<string, unknown>,
      podcast: undefined,
      feedPassword: undefined,
      callbacks: { onProgress: () => void }
    ) => Promise<{ cancelled: boolean; localFileUri?: string }>;
    copyImportedMediaFile: (
      sourceUri: string,
      originalName: string,
      episodeId: string
    ) => Promise<{ localFileUri: string; fileSizeBytes: number }>;
    deletePearStorageDirectory: () => void;
  }

  /**
   * A fresh downloadManager on an in-memory disk: file URI to size in bytes. Every folder
   * exists until deleted. A copy from a URI in `failingCopies` writes part of the file, then
   * throws.
   */
  function loadOnFakeDisk() {
    const disk = new Map<string, number>();
    const deletedDirs = new Set<string>();
    const failingCopies = new Set<string>();
    const uriOf = (parent: unknown, name?: string): string => {
      const base = typeof parent === 'string' ? parent : (parent as { uri: string }).uri;
      return name === undefined ? base : `${base}/${name}`;
    };
    class FakeDirectory {
      readonly uri: string;
      constructor(parent: unknown, name: string) {
        this.uri = uriOf(parent, name);
      }
      get exists() {
        return !deletedDirs.has(this.uri);
      }
      create() {
        deletedDirs.delete(this.uri);
      }
      delete() {
        deletedDirs.add(this.uri);
      }
    }
    class FakeFile {
      readonly uri: string;
      constructor(parent: unknown, name?: string) {
        this.uri = uriOf(parent, name);
      }
      get exists() {
        return disk.has(this.uri);
      }
      get size() {
        return disk.get(this.uri) ?? 0;
      }
      delete() {
        disk.delete(this.uri);
      }
      async move(to: FakeFile) {
        disk.set(to.uri, this.size);
        disk.delete(this.uri);
      }
      copy(to: FakeFile) {
        if (!failingCopies.has(this.uri)) {
          disk.set(to.uri, this.size);
          return;
        }
        disk.set(to.uri, Math.floor(this.size / 2));
        throw new Error('copy failed');
      }
    }
    class FakeDownloadTask {
      constructor(
        readonly url: string,
        private readonly file: FakeFile
      ) {}
      async downloadAsync() {
        disk.set(this.file.uri, DOWNLOADED_BYTES);
        return this.file;
      }
      release() {}
    }
    const dm = loadRuntimeTsModule('src/engine/downloads/downloadManager.ts', {
      'expo-file-system': {
        Directory: FakeDirectory,
        File: FakeFile,
        DownloadTask: FakeDownloadTask,
        Paths: { document: 'file:///doc', cache: 'file:///cache' },
      },
      'expo-file-system/legacy': { getFreeDiskStorageAsync: async () => 0 },
      'expo-network': {
        getNetworkStateAsync: async () => ({ isConnected: true, isInternetReachable: true }),
        addNetworkStateListener: () => ({ remove: () => {} }),
      },
      'expo-sharing': { isAvailableAsync: async () => false, shareAsync: async () => {} },
    }) as unknown as StorageWatchingDownloadManager;
    return { dm, disk, deletedDirs, failingCopies };
  }

  const episode = (id: string) => ({
    id,
    mediaUrl: `https://cdn.example.com/${id}.mp3`,
    mimeType: 'audio/mpeg',
    mediaType: 'audio',
    fileSizeBytes: DOWNLOADED_BYTES,
  });

  it('a Cancel with no transfer running announces the partial file it deleted (Astra F1)', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { dm, disk } = loadOnFakeDisk();
    disk.set(`${MEDIA_DIR}/ep_1.part`, DOWNLOADED_BYTES);
    let calls = 0;
    dm.onStorageChanged(() => {
      calls += 1;
    });
    dm.cancelEpisodeDownload('ep_1');
    assert.equal(disk.has(`${MEDIA_DIR}/ep_1.part`), false);
    t.mock.timers.tick(COALESCE_MS - 1);
    assert.equal(calls, 0, 'not before the burst is over');
    t.mock.timers.tick(1);
    assert.equal(calls, 1);
    dm.cancelEpisodeDownload('ep_1');
    t.mock.timers.tick(COALESCE_MS);
    assert.equal(calls, 1, 'nothing deleted, nothing announced');
  });

  it('deleting downloads announces once per burst, and a missing file or no URI announces nothing', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { dm, disk } = loadOnFakeDisk();
    disk.set(`${MEDIA_DIR}/ep_a.mp3`, DOWNLOADED_BYTES);
    disk.set(`${MEDIA_DIR}/ep_b.mp3`, DOWNLOADED_BYTES);
    let calls = 0;
    dm.onStorageChanged(() => {
      calls += 1;
    });
    dm.deleteLocalMediaFile(`${MEDIA_DIR}/ep_a.mp3`);
    dm.deleteLocalMediaFile(`${MEDIA_DIR}/ep_b.mp3`);
    dm.deleteLocalMediaFile(`${MEDIA_DIR}/missing.mp3`);
    dm.deleteLocalMediaFile(undefined);
    assert.equal(disk.size, 0);
    t.mock.timers.tick(COALESCE_MS);
    assert.equal(calls, 1, 'a bulk delete reads once');
    dm.deleteLocalMediaFile(`${MEDIA_DIR}/missing.mp3`);
    t.mock.timers.tick(COALESCE_MS);
    assert.equal(calls, 1);
  });

  it('a settled transfer announces even when it deletes nothing (its file grew)', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { dm, disk } = loadOnFakeDisk();
    let calls = 0;
    dm.onStorageChanged(() => {
      calls += 1;
    });
    const outcome = await dm.downloadEpisodeMedia(episode('ep_1'), undefined, undefined, { onProgress: () => {} });
    assert.equal(outcome.localFileUri, `${MEDIA_DIR}/ep_1.mp3`);
    assert.equal(disk.get(`${MEDIA_DIR}/ep_1.mp3`), DOWNLOADED_BYTES);
    t.mock.timers.tick(COALESCE_MS);
    assert.equal(calls, 1);
  });

  it("a settle then the caller's rollback delete reads once, after the delete (Astra F2, DeepSeek F1)", async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { dm, disk } = loadOnFakeDisk();
    const finalUri = `${MEDIA_DIR}/ep_1.mp3`;
    const fileThereAtRead: boolean[] = [];
    dm.onStorageChanged(() => {
      fileThereAtRead.push(disk.has(finalUri));
    });
    const outcome = await dm.downloadEpisodeMedia(episode('ep_1'), undefined, undefined, { onProgress: () => {} });
    assert.equal(outcome.localFileUri, finalUri);
    assert.deepEqual(fileThereAtRead, [], 'the settle reads nothing yet, while the file is still there');
    // As usePineStore.downloadEpisode does when the token is gone or the enclosure changed.
    dm.deleteLocalMediaFile(outcome.localFileUri);
    t.mock.timers.tick(COALESCE_MS);
    assert.deepEqual(fileThereAtRead, [false]);
  });

  it('a completed local import copy announces the space it took (Astra follow-up F1)', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { dm, disk } = loadOnFakeDisk();
    const source = 'file:///inbox/talk.mp3';
    disk.set(source, DOWNLOADED_BYTES);
    let calls = 0;
    dm.onStorageChanged(() => {
      calls += 1;
    });
    const copied = await dm.copyImportedMediaFile(source, 'talk.mp3', 'imp_1');
    assert.deepEqual(copied, { localFileUri: `${MEDIA_DIR}/imported_imp_1.mp3`, fileSizeBytes: DOWNLOADED_BYTES });
    t.mock.timers.tick(COALESCE_MS);
    assert.equal(calls, 1);
  });

  it('a local import copy that fails midway deletes what it wrote and rethrows (Astra follow-up F1)', async () => {
    const { dm, disk, failingCopies } = loadOnFakeDisk();
    const source = 'file:///inbox/talk.mp3';
    disk.set(source, DOWNLOADED_BYTES);
    failingCopies.add(source);
    await assert.rejects(dm.copyImportedMediaFile(source, 'talk.mp3', 'imp_1'), /copy failed/);
    assert.equal(disk.has(`${MEDIA_DIR}/imported_imp_1.mp3`), false);
    assert.deepEqual([...disk.keys()], [source], 'the source stays');
  });

  it('deleting the Pear store folder announces it, and a missing folder announces nothing (Astra follow-up F2)', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { dm, deletedDirs } = loadOnFakeDisk();
    let calls = 0;
    dm.onStorageChanged(() => {
      calls += 1;
    });
    dm.deletePearStorageDirectory();
    assert.ok(deletedDirs.has('file:///doc/pine_pear_store'));
    t.mock.timers.tick(COALESCE_MS);
    assert.equal(calls, 1);
    dm.deletePearStorageDirectory();
    t.mock.timers.tick(COALESCE_MS);
    assert.equal(calls, 1);
  });

  it('the free-space hook watches onStorageChanged and starts from the current app state (Astra F3)', () => {
    const repoRoot = path.resolve(__dirname, '../../..');
    const hook = fs.readFileSync(path.join(repoRoot, 'src/components/useDeviceFreeSpace.ts'), 'utf8');
    assert.ok(hook.includes("let wasInBackground = AppState.currentState === 'background';"));
    assert.ok(hook.includes('onStorageChanged(refreshFreeSpace)'));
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
    const work = storeSrc.slice(storeSrc.indexOf('subscribeToFeed: async'), storeSrc.indexOf('unsubscribeFromPodcast: async'));
    const fetch = work.indexOf('await fetchAndParseFeed(cleanUrl');
    // The id the parse will derive, so the refusal names the moved show's id too.
    assert.ok(work.includes("const expectedId = stableId('pod', normalizeFeedUrl(cleanUrl));"));
    const before = work.indexOf('const heldBeforeFetch = await movedShowHoldingId(expectedId, cleanUrl);');
    assert.ok(before !== -1 && before < fetch, 'a dead or offline old address is refused before any request');
    const refuse = work.indexOf('if (heldBeforeFetch) throw reusedFeedAddressError(heldBeforeFetch, expectedId);');
    assert.ok(refuse > before && refuse < fetch);
    const after = work.indexOf('const movedShowFeedUrl = await movedShowHoldingId(podcast.id, podcast.feedUrl);');
    assert.ok(after > fetch, 'checked again: a refresh can move a show while the request runs');
    assert.ok(work.indexOf('throw reusedFeedAddressError(movedShowFeedUrl, podcast.id);') > after);
    for (const write of ['SecureSecrets.setPodcastPassword(podcast.id', 'PineDatabase.commitSubscription(']) {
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
      const start = storeSrc.indexOf(marker);
      const restore = storeSrc.slice(start, storeSrc.indexOf('\n    },', start));
      const skip = restore.indexOf('if (isReusedFeedAddressError(error)) {');
      assert.ok(skip !== -1, `${marker} matches the refusal`);
      assert.ok(skip < restore.indexOf('const fallbackPod: Podcast'), 'before the offline fallback');
      assert.ok(restore.slice(skip, skip + 200).includes('podcastsSkipped++;'));
      // Both restores pass the id the backup listed, never one normalization filled in.
      const target = 'skippedShows.set(cleanUrl, skippedShowStatesTarget(listedId, error, backupFeedUrls));';
      assert.ok(restore.slice(skip, skip + 400).includes(target), `${marker} picks the moved show by its listed id`);
      const listed = marker.startsWith('import')
        ? 'const listedId = backup.listedPodcastIds[index];'
        : '({ pod, listedId: snap.listedPodcastIds?.[index] })';
      assert.ok(restore.includes(listed), `${marker} reads the listed id`);
      const read = restore.indexOf('const backupFeedUrls = feedUrlsOfRestoredShows(');
      assert.ok(read !== -1 && read < skip, `${marker} reads the backup's feeds once`);
      assert.match(restore, /return \{ podcastsRestored, podcastsSkipped, (?:podcastsDeferred, )?playlistsRestored/, 'the summary returns the count');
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
    assert.ok(
      adds.slice(refusal, refusal + 260).includes('else failed.push({ feedUrl, backlogAnchor'),
      'only other failures stay pending'
    );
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

describe('Hidden show storage', () => {
  it('final preview – SQLite promotion can move the saved feed without changing ids', async () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      const db = openPineDatabase(sqlite);
      const saved = makePodcast({ notSubscribed: true });
      const moved = makePodcast({ feedUrl: 'https://moved.example/feed' });
      await db.upsertPodcast(saved);
      await db.upsertEpisode(makeEpisode({ positionMs: 123 }));
      const input = { promoting: true, previousFeedUrl: saved.feedUrl, podcast: moved, episodes: [],
        delta: null, tombstones: { unsubscribedFeeds: {}, deletedPlaylists: {} }, playlistRevisions: new Map() };
      await db.commitSubscription(input);
      const after = await db.loadAll();
      assert.deepEqual(after.podcasts.map(p => p.feedUrl), [moved.feedUrl]);
      assert.equal(after.episodes[0].positionMs, 123);
    } finally { sqlite.close(); }
  });

  it('mapPodcastRow reads not_subscribed', () => {
    const { mapPodcastRow } = loadRuntimeTsModule('src/engine/storage/database.ts', {
      'expo-sqlite': {}, 'suffix:modules/pine-system-volume': {},
    }) as { mapPodcastRow: (row: { not_subscribed?: number }) => Podcast };
    assert.equal(mapPodcastRow({ not_subscribed: 1 }).notSubscribed, true);
    assert.equal(mapPodcastRow({ not_subscribed: 0 }).notSubscribed, undefined);
    assert.equal(mapPodcastRow({}).notSubscribed, undefined);
  });

  it('rolls back the whole Add on delta failure, then advances the playlist revision on success', async () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      const db = openPineDatabase(sqlite);
      const hidden = makePodcast({ notSubscribed: true });
      const saved = makeEpisode({ positionMs: 101, isStarred: true });
      await db.upsertPodcast(hidden);
      await db.upsertEpisode(saved);
      await db.upsertPlaylist(makePlaylist({ manualEpisodeIds: [saved.id], updatedAt: T0 }));
      sqlite.exec("CREATE TRIGGER reject_delta BEFORE INSERT ON subscription_deltas BEGIN SELECT RAISE(ABORT,'delta failed'); END");
      const promote = async () => db.commitSubscription({ promoting: true,
        podcast: makePodcast({ title: 'Live' }),
        episodes: [makeEpisode({ mediaUrl: 'https://cdn.example.com/new' }), makeEpisode({ id: 'two', guid: 'two' })],
        delta: { feedUrl: FEED, op: 'add', timestamp: T0 }, tombstones: { unsubscribedFeeds: {}, deletedPlaylists: {} },
        playlistRevisions: new Map([['pl_1', T0 + 1]]),
      });
      await assert.rejects(promote(), /delta failed/);
      const before = await db.loadAll();
      assert.equal(before.podcasts[0].notSubscribed, true);
      assert.equal(before.podcasts[0].title, hidden.title);
      assert.deepEqual(before.episodes.map(e => e.mediaUrl), [saved.mediaUrl]);
      sqlite.exec('DROP TRIGGER reject_delta');
      await promote();
      const after = await db.loadAll();
      assert.equal(after.podcasts[0].notSubscribed, undefined);
      assert.equal(after.episodes.length, 2);
      assert.equal(after.episodes.find(e => e.id === saved.id)?.positionMs, 101);
      assert.equal(sqlite.prepare("SELECT updated_at FROM playlists WHERE id='pl_1'").get()?.updated_at, T0 + 1);
    } finally { sqlite.close(); }
  });

  it('promotion keeps the downloaded size and a later settings patch keeps the new login', async () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      const db = openPineDatabase(sqlite);
      await db.upsertPodcast(makePodcast({ notSubscribed: true }));
      await db.upsertEpisode(makeEpisode({ downloadStatus: 'downloaded', fileSizeBytes: 12000, localFileUri: 'file:///one' }));
      const podcast = makePodcast();
      podcast.settings.username = 'listener';
      await db.commitSubscription({ promoting: true, podcast, episodes: [makeEpisode({ fileSizeBytes: 0 })], delta: null,
        tombstones: { unsubscribedFeeds: {}, deletedPlaylists: {} }, playlistRevisions: new Map() });
      assert.equal((await db.loadAll()).episodes[0].fileSizeBytes, 12000);
      const patcher = db as unknown as { patchPodcastSettings(id: string, patch: object, at: number): Promise<void> };
      await patcher.patchPodcastSettings(podcast.id, { playbackSpeed: 1.75 }, T0);
      const [show] = (await db.loadAll()).podcasts;
      assert.equal(show.settings.username, 'listener');
      assert.equal(show.settings.playbackSpeed, 1.75);
    } finally { sqlite.close(); }
  });

  it('promotes once and a stale upsert cannot hide the show again', async () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      const db = openPineDatabase(sqlite);
      const hidden = makePodcast({ notSubscribed: true });
      await db.upsertPodcast(hidden);
      assert.equal((await db.loadAll()).podcasts[0].notSubscribed, true);
      await db.commitSubscription({ promoting: true,
        podcast: makePodcast({ subscribedAt: T0 + 1 }), episodes: [], delta: null,
        tombstones: { unsubscribedFeeds: {}, deletedPlaylists: {} }, playlistRevisions: new Map(),
      });
      await db.upsertPodcast(hidden);
      const [show] = (await db.loadAll()).podcasts;
      assert.equal(show.notSubscribed, undefined);
      assert.equal(show.subscribedAt, T0 + 1);
    } finally { sqlite.close(); }
  });
});

it('hidden shows and local episode references stay out of cloud backups', () => {
  const show = makePodcast({ id: 'hidden', feedUrl: 'https://hidden.example/rss', notSubscribed: true });
  const ep = makeEpisode({ id: 'hidden-ep', podcastId: show.id, guid: 'hidden', isStarred: true });
  const backup = buildCloudBackupSnapshot({
    deviceId: 'd', settings: DEFAULT_GLOBAL_SETTINGS, podcasts: [makePodcast(), show],
    episodes: [makeEpisode({ isStarred: true }), ep],
    playlists: [makePlaylist({ manualEpisodeIds: [ep.id, 'ep_1'] })],
  });
  assert.deepEqual(backup.podcasts?.map(p => p.id), ['pod_1']);
  assert.deepEqual(backup.episodeStates?.map(s => s.guid), ['g1']);
  assert.deepEqual(backup.playlists?.[0].manualEpisodeIds, ['ep_1']);
});

it('hidden show flags from backup files are discarded', () => {
  const restored = normalizeBackupPodcast({ ...makePodcast(), notSubscribed: true });
  assert.ok(restored && !('notSubscribed' in restored));
});

describe('Hidden show sync', () => {
  const hidden = makePodcast({ id: 'hidden', feedUrl: 'https://hidden.example/rss', notSubscribed: true });
  const podcasts = [makePodcast(), hidden];
  const episodes = [makeEpisode({ isStarred: true }),
    makeEpisode({ id: 'local', podcastId: hidden.id, guid: 'local', isPlayed: true })];
  const playlists = [makePlaylist({ manualEpisodeIds: ['ep_1', 'local'] })];

  it('pending hidden states stay local in both backup formats and deferred subscriptions never duplicate live ones', () => {
    const waiting = { podcastFeedUrl: hidden.feedUrl, guid: 'waiting', title: 'Private',
      positionMs: 100, durationMs: 200, isPlayed: false, isStarred: true, bookmarks: [], updatedAt: T0 };
    const pending = [waiting, { ...waiting, guid: 'allowed', podcastFeedUrl: 'https://other.example/rss' }];
    const json = parsePineBackup(serializePineBackup(DEFAULT_GLOBAL_SETTINGS, podcasts, episodes, [], pending));
    const cloud = buildCloudBackupSnapshot({
      deviceId: 'd', settings: DEFAULT_GLOBAL_SETTINGS, podcasts, episodes, playlists,
      pendingEpisodeStates: pending, deferredSubscriptions: [{ ...podcasts[0], title: 'stale' }],
    });
    assert.deepEqual(cloud.episodeStates?.map(s => s.guid), ['g1', 'allowed']);
    assert.deepEqual(json.episodeStates.map(s => s.guid), ['g1', 'allowed']);
    assert.deepEqual(cloud.podcasts?.map(p => p.title), [podcasts[0].title]);
  });

  for (const smart of [false, true]) {
    it('a filtered Pear playlist cannot delete a subscribed peer’s entry, smart ' + smart, () => {
      const list = smart ? makePlaylist({ isSmart: true, rules: { ...DEFAULT_SMART_RULES, podcastIds: [hidden.id] } })
        : playlists[0];
      const remote = snapshot('peer', { podcasts: [podcasts[0], { ...hidden, notSubscribed: false }],
        episodes, playlists: [list] });
      const local = snapshot('here', { podcasts, episodes, playlists: [{ ...list, updatedAt: T0 + 1 }] });
      assert.deepEqual(mergePearSnapshots(remote, local).playlistsToUpsert, []);
      assert.ok(!JSON.stringify(local.playlists).includes(smart ? hidden.id : 'local'));
    });
  }

  it('promotion advances a smart scope revision as well as manual membership', () => {
    const smart = makePlaylist({ isSmart: true, rules: { ...DEFAULT_SMART_RULES, podcastIds: [hidden.id] } });
    assert.equal(promotionPlaylistRevisions([smart], [episodes[1]], T0).get(smart.id), T0 + 1);
  });

  it('omits the subscription, state and manual episode ID from Pear', () => {
    const snap = snapshot('here', { podcasts, episodes, playlists });
    assert.equal(Object.keys(snap.subscriptions).length, 1);
    assert.deepEqual(Object.values(snap.episodes).map(s => s.guid), ['g1']);
    assert.equal(snap.playlists.pl_1, undefined);
  });

  it('a peer with the unchanged local-only playlist cannot erase the newly shareable entry', () => {
    const list = makePlaylist({ manualEpisodeIds: ['local'] });
    const remote = snapshot('peer', { podcasts, episodes, playlists: [list] });
    assert.equal(remote.playlists[list.id], undefined);
    const revision = promotionPlaylistRevisions([list], [episodes[1]], T0).get(list.id)!;
    const local = snapshot('here', { podcasts: [podcasts[0], { ...hidden, notSubscribed: false }],
      episodes, playlists: [{ ...list, updatedAt: revision }] });
    assert.deepEqual(mergePearSnapshots(local, remote).playlistsToUpsert, []);
    assert.deepEqual(mergePearSnapshots(remote, local).playlistsToUpsert[0].manualEpisodeIds, ['local']);
  });

  it('final preview – both backups keep deferred restore states and original list references only', () => {
    const original = makePodcast({ id: hidden.id, feedUrl: hidden.feedUrl });
    const deferred = [{ ...original, restoredPlaylistRefs: [
      { id: playlists[0].id, episodeIds: ['local'], scope: false }, { id: 'smart', episodeIds: [], scope: true },
    ] }];
    const more = [...episodes, makeEpisode({ id: 'private', podcastId: hidden.id, guid: 'private', isPlayed: true })];
    const lists = [{ ...playlists[0], manualEpisodeIds: ['local', 'private'] },
      makePlaylist({ id: 'smart', isSmart: true, rules: { ...DEFAULT_SMART_RULES, podcastIds: [hidden.id] } })];
    const pending = [{ podcastFeedUrl: hidden.feedUrl, guid: 'waiting', title: 'Original',
      positionMs: 100, durationMs: 200, isPlayed: false, isStarred: true, bookmarks: [], updatedAt: T0 }];
    const cloud = buildCloudBackupSnapshot({
      deviceId: 'd', settings: DEFAULT_GLOBAL_SETTINGS, podcasts, episodes: more, playlists: lists,
      pendingEpisodeStates: pending, deferredSubscriptions: deferred,
    });
    const json = JSON.parse(serializePineBackup(DEFAULT_GLOBAL_SETTINGS, podcasts, more, lists, pending, deferred));
    for (const out of [cloud, json]) {
      assert.deepEqual(out.episodeStates.map((s: { guid: string }) => s.guid), ['g1', 'waiting']);
      assert.deepEqual(out.playlists[0].manualEpisodeIds, ['local']);
      assert.deepEqual(out.playlists[1].rules.podcastIds, [hidden.id]);
      assert.ok(!JSON.stringify(out.podcasts).includes('restoredPlaylistRefs'));
    }
  });

  it('carries a pending subscription without copying hidden state into the next backup', () => {
    const original = makePodcast({ id: hidden.id, feedUrl: hidden.feedUrl, title: 'From backup' });
    const backup = buildCloudBackupSnapshot({
      deviceId: 'd', settings: DEFAULT_GLOBAL_SETTINGS, podcasts, episodes, playlists,
      deferredSubscriptions: [original],
    });
    assert.equal(backup.podcasts?.find(p => p.id === hidden.id)?.title, 'From backup');
    assert.deepEqual(backup.episodeStates?.map(s => s.guid), ['g1']);
    assert.deepEqual(backup.playlists?.[0].manualEpisodeIds, ['ep_1']);
  });

  it('queues played actions only for subscriptions', () => {
    const actions = buildPlayedStateActions(episodes, new Map(podcasts.map(p => [p.id, p])), true, T0);
    assert.deepEqual(actions.map(a => a.guid), ['g1']);
  });

  it('omits hidden shows, their episodes and manual membership from JSON', () => {
    const data = parsePineBackup(serializePineBackup(DEFAULT_GLOBAL_SETTINGS, podcasts, episodes, playlists));
    assert.deepEqual(data.podcasts.map(p => p.id), ['pod_1']);
    assert.deepEqual(data.episodeStates.map(e => e.guid), ['g1']);
    assert.deepEqual(data.playlists[0].manualEpisodeIds, ['ep_1']);
  });

  it('canonicalizes missing vs null smartSpeed across mixed-version Pear peers and sanitizes non-booleans', () => {
    const feedUrl = 'https://example.com/mixed-peer.xml';
    const baseSettings = { ...DEFAULT_PODCAST_SETTINGS, playbackSpeed: 1.25 };
    const { smartSpeed: _omitted, ...legacySettings } = baseSettings;
    const localSnap = {
      version: 1 as const,
      deviceId: 'dev_new',
      generatedAt: T0,
      subscriptions: {
        [feedUrl]: {
          feedUrl,
          subscribed: true,
          updatedAt: T0,
          settingsUpdatedAt: T0,
          subscribedAt: T0,
          settings: { ...baseSettings, smartSpeed: null },
        },
      },
      episodes: {},
      playlists: {},
    };
    const remoteOldPeer = {
      version: 1 as const,
      deviceId: 'dev_old',
      generatedAt: T0,
      subscriptions: {
        [feedUrl]: {
          feedUrl,
          subscribed: true,
          updatedAt: T0,
          settingsUpdatedAt: T0,
          subscribedAt: T0,
          settings: legacySettings,
        },
      },
      episodes: {},
      playlists: {},
    };
    const merged = mergePearSnapshots(localSnap, remoteOldPeer);
    assert.equal(merged.changed, false, 'equal-revision peer omitting smartSpeed must not trigger reapply loop');
    assert.deepEqual(merged.podcastSettingsToUpdate, []);

    // Even when local has explicit smartSpeed: false and legacy peer omits smartSpeed at equal rev, no loop occurs.
    const localExplicitSnap = {
      ...localSnap,
      subscriptions: {
        [feedUrl]: {
          ...localSnap.subscriptions[feedUrl],
          settings: { ...baseSettings, smartSpeed: false },
        },
      },
    };
    const mergedExplicit = mergePearSnapshots(localExplicitSnap, remoteOldPeer);
    assert.equal(mergedExplicit.changed, false, 'equal-revision legacy subset must not loop over explicit local smartSpeed');
    assert.deepEqual(mergedExplicit.podcastSettingsToUpdate, []);

    // Regression (Astra R3 #1): once the legacy peer upgrades and hydrates smartSpeed: null at the same revision,
    // both sides must converge to the explicit boolean override (never erasing it), while newer explicit null clears win.
    for (const explicitVal of [false, true] as const) {
      const withExplicit = {
        ...localSnap,
        subscriptions: {
          [feedUrl]: {
            ...localSnap.subscriptions[feedUrl],
            settings: { ...baseSettings, smartSpeed: explicitVal },
          },
        },
      };
      const withNull = {
        ...localSnap,
        deviceId: 'dev_upgraded',
        subscriptions: {
          [feedUrl]: {
            ...localSnap.subscriptions[feedUrl],
            settings: { ...baseSettings, smartSpeed: null },
          },
        },
      };
      const aMerged = mergePearSnapshots(withExplicit, withNull);
      assert.equal(aMerged.merged.subscriptions[feedUrl].settings?.smartSpeed, explicitVal);
      assert.equal(aMerged.podcastSettingsToUpdate.length, 0);
      const bMerged = mergePearSnapshots(withNull, withExplicit);
      assert.equal(bMerged.merged.subscriptions[feedUrl].settings?.smartSpeed, explicitVal);
      assert.equal(bMerged.podcastSettingsToUpdate[0]?.settings.smartSpeed, explicitVal);

      const newerClear = {
        ...withNull,
        subscriptions: {
          [feedUrl]: {
            ...withNull.subscriptions[feedUrl],
            updatedAt: T0 + 1000,
            settingsUpdatedAt: T0 + 1000,
          },
        },
      };
      const clearMerged = mergePearSnapshots(withExplicit, newerClear);
      assert.equal(clearMerged.merged.subscriptions[feedUrl].settings?.smartSpeed, null);
      assert.equal(clearMerged.podcastSettingsToUpdate[0]?.settings.smartSpeed, null);
    }

    const remoteMalformed = {
      ...remoteOldPeer,
      subscriptions: {
        [feedUrl]: {
          ...remoteOldPeer.subscriptions[feedUrl],
          updatedAt: T0 + 1000,
          settingsUpdatedAt: T0 + 1000,
          settings: { ...baseSettings, smartSpeed: 'false' as unknown as boolean },
        },
      },
    };
    const sanitized = mergePearSnapshots(localSnap, remoteMalformed);
    assert.equal(sanitized.podcastSettingsToUpdate[0]?.settings.smartSpeed, null);
  });
});

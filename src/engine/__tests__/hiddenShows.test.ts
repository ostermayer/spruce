import { it } from 'node:test';
import assert from 'node:assert/strict';
import type { Episode, Podcast } from '../../models/types';
import { buildBacklogIndex, countsAsUnplayed, isBacklogEpisode, nextPlayedForToggle } from '../library/backlog';
import {
  hiddenShowIdsToRemove, hiddenShowRows, isSubscribedShow, subscribedShows, syncsAsSubscription,
  type HiddenShowKeepers,
} from '../library/hiddenShows';

const show = { id: 'show', subscribedAt: 10, notSubscribed: true } as Podcast;
const episode = {
  podcastId: show.id, id: 'ep', pubDate: 22, positionMs: 0, isPlayed: false,
  downloadStatus: 'not_downloaded', bookmarks: [],
} as unknown as Episode;

it('distinguishes local shows from subscriptions and Imported Media', () => {
  assert.equal(isSubscribedShow({}), true);
  assert.equal(isSubscribedShow(show), false);
  assert.equal(syncsAsSubscription({}), true);
  assert.equal(syncsAsSubscription(show), false);
  assert.equal(syncsAsSubscription({ isImportedMedia: true }), false);
  assert.deepEqual(subscribedShows([show, {}, { isImportedMedia: true } as Podcast]), [{}, { isImportedMedia: true }]);
});

it('keeps a hidden show until the last local use ends, including Up Next after download deletion', () => {
  const ids = new Set([episode.id]);
  const remove = (patch: Partial<Episode>, keep: Partial<HiddenShowKeepers> = {}) =>
    hiddenShowIdsToRemove([show, { ...show, id: 'sub', notSubscribed: false },
      { ...show, id: 'local', isImportedMedia: true }], [{ ...episode, ...patch }], {
      playingId: null, playlistEpisodeIds: new Set(), upNextIds: new Set(), queuedDownloadIds: new Set(), ...keep,
    });
  for (const downloadStatus of ['downloaded', 'downloading', 'queued', 'failed'] as const) {
    assert.deepEqual(remove({ downloadStatus }), []);
  }
  assert.deepEqual(remove({ downloadStatus: 'not_downloaded' }, { upNextIds: ids }), []);
  assert.deepEqual(remove({}, { queuedDownloadIds: ids }), []);
  assert.deepEqual(remove({}, { playingId: episode.id }), []);
  assert.deepEqual(remove({}, { playlistEpisodeIds: ids }), []);
  assert.deepEqual(remove({ positionMs: 100 }), []);
  assert.deepEqual(remove({ isStarred: true }), []);
  assert.deepEqual(remove({ bookmarks: [{ id: 'b', episodeId: 'ep', note: '', createdAt: 1, positionMs: 0 }] }), []);
  assert.deepEqual(remove({ isPlayed: true, positionMs: 100 }), ['show']);
  assert.deepEqual(remove({}), ['show']);
});

it('saves just the chosen episode and clears the first-store flag', () => {
  const feed = { podcast: { ...show, notSubscribed: false, awaitingFirstEpisodes: true }, episodes: [episode] };
  const saved = hiddenShowRows(feed, 'ep', 15);
  assert.equal(saved?.podcast.notSubscribed, true);
  assert.equal(saved?.podcast.subscribedAt, 15);
  assert.equal(saved?.podcast.awaitingFirstEpisodes, undefined);
  assert.equal(saved?.episode, episode);
  assert.equal(hiddenShowRows(feed, 'unknown', 15), null);
});

it('hidden downloads and touched episodes never reach Unplayed or the badge', () => {
  const saved = { ...episode, id: 'saved', downloadStatus: 'downloaded' as const };
  const backlog = buildBacklogIndex([show], [episode, saved]);
  assert.equal(nextPlayedForToggle(episode, isBacklogEpisode(episode, backlog)), true);
  assert.equal(nextPlayedForToggle({ isPlayed: true }, false), false);
  assert.equal(countsAsUnplayed(episode, backlog), false);
  assert.equal(countsAsUnplayed(saved, backlog), false);
  assert.equal(countsAsUnplayed({ ...episode, positionMs: 100 }, backlog), false);
});

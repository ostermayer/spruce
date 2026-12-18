import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_PODCAST_SETTINGS, Episode, Podcast } from '../../models/types';
import { applyBulkPlayedState, LiveUnmark } from '../library/libraryEdits';
import { KeptPlace, MarkedPlaces, restoredPlaceOnUnmark } from '../playback/markedPlaces';
import { buildPlayedStateActions } from '../sync/gpodderSync';
import { countEpisodesToMark, markEpisodesConfirmation } from '../utils/confirmationCopy';

const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;

function makeEpisode(id: string, overrides: Partial<Episode> = {}): Episode {
  return {
    id,
    podcastId: 'pod',
    guid: `guid-${id}`,
    title: id,
    description: '',
    pubDate: NOW,
    durationMs: HOUR,
    positionMs: 0,
    mediaUrl: `https://cdn.example.com/${id}.mp3`,
    mediaType: 'audio',
    mimeType: 'audio/mpeg',
    fileSizeBytes: 0,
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

const PODCAST: Podcast = {
  id: 'pod',
  feedUrl: 'https://feeds.example.com/show.xml',
  title: 'Show',
  author: '',
  description: '',
  artworkUrl: '',
  categories: [],
  explicit: false,
  lastRefreshedAt: 0,
  subscribedAt: 0,
  updatedAt: 0,
  settings: { ...DEFAULT_PODCAST_SETTINGS },
};

describe('MarkedPlaces: the place a Mark Played took, for this session (B2)', () => {
  it('remembers a place and gives it once; peek leaves it', () => {
    const places = new MarkedPlaces();
    places.remember('a', 600_000);
    assert.equal(places.peek('a'), 600_000);
    assert.equal(places.take('b'), undefined);
    assert.equal(places.take('a'), 600_000);
    assert.equal(places.take('a'), undefined);
    assert.equal(places.peek('a'), undefined);
  });

  it('no place, forget and forgetAll leave nothing', () => {
    const places = new MarkedPlaces();
    places.remember('a', 600_000);
    places.remember('a', 0);
    assert.equal(places.take('a'), undefined);
    places.remember('nan', Number.NaN);
    assert.equal(places.take('nan'), undefined);
    places.remember('c', 1);
    places.remember('d', 2);
    places.remember('e', 3);
    places.forget('c');
    places.forgetAll(['d', 'x']);
    assert.deepEqual([places.take('c'), places.take('d'), places.take('e')], [undefined, undefined, 3]);
  });
});

describe('restoredPlaceOnUnmark: the near-end rules of the live path', () => {
  it('gives a place back below the threshold, outside the finished tail and Skip Outro', () => {
    assert.deepEqual(restoredPlaceOnUnmark(600_000, HOUR, 95), { positionMs: 600_000, durationMs: HOUR });
    assert.equal(restoredPlaceOnUnmark(3_420_000, HOUR, 95), undefined, 'exactly 95%');
    assert.deepEqual(restoredPlaceOnUnmark(3_419_000, HOUR, 95), { positionMs: 3_419_000, durationMs: HOUR });
    assert.equal(restoredPlaceOnUnmark(3_000_000, HOUR, 80), undefined, 'a lower threshold');
    // A short episode below the threshold, but within its last 10 s.
    assert.equal(restoredPlaceOnUnmark(16_000, 25_000, 95), undefined);
    assert.equal(restoredPlaceOnUnmark(3_200_000, HOUR, 95, { skipOutroSeconds: 450 }), undefined);
    assert.deepEqual(restoredPlaceOnUnmark(3_200_000, HOUR, 95, { skipOutroSeconds: 0 }), {
      positionMs: 3_200_000,
      durationMs: HOUR,
    });
  });

  it('keeps below what a gPodder peer reads as played, and none of unknown length (round 1, Astra F6)', () => {
    const edge = 3_059_600;
    assert.deepEqual(restoredPlaceOnUnmark(edge, HOUR, 95), { positionMs: edge, durationMs: HOUR });
    assert.equal(restoredPlaceOnUnmark(edge, HOUR, 95, { gpodder: true }), undefined);
    // A peer would judge play(570, total 0) against its own length, and could read it as played.
    assert.equal(restoredPlaceOnUnmark(570_000, 0, 95), undefined);
    assert.equal(restoredPlaceOnUnmark(570_000, Number.NaN, 95), undefined);
    assert.equal(restoredPlaceOnUnmark(undefined, HOUR, 95), undefined);
    assert.equal(restoredPlaceOnUnmark(0, HOUR, 95), undefined);
  });
});

describe('Bulk Mark Unplayed gives back the places a Mark Played took', () => {
  const kept = (positionMs: number): KeptPlace => ({ positionMs, durationMs: HOUR });
  const library = [
    makeEpisode('marked', { isPlayed: true, playedAt: NOW, positionMs: HOUR }),
    makeEpisode('played', { isPlayed: true, playedAt: NOW, positionMs: HOUR }),
    // Unplayed with a saved place: a reset, even with a place remembered for it.
    makeEpisode('started', { positionMs: 90_000 }),
    makeEpisode('live', { isPlayed: true, playedAt: NOW, positionMs: HOUR }),
  ];
  const restored = new Map([
    ['marked', kept(600_000)],
    ['started', kept(30_000)],
    ['live', kept(1_200_000)],
  ]);
  // The player holds "live" and resets it: the player's answer wins over a remembered place.
  const live: LiveUnmark = { id: 'live', positionMs: HOUR };

  it('restores a played episode, resets the rest, and the live item follows the player', () => {
    const { changed } = applyBulkPlayedState(library, () => true, false, NOW + 1, () => false, live, restored);
    assert.deepEqual(
      changed.map((e) => [e.id, e.positionMs, e.isPlayed]),
      [
        ['marked', 600_000, false],
        ['played', 0, false],
        ['started', 0, false],
        ['live', 0, false],
      ]
    );
    assert.equal(countEpisodesToMark(library, false, () => false, live), changed.length);
  });

  it('a Mark Played ignores remembered places', () => {
    const fresh = [makeEpisode('fresh', { positionMs: 600_000 })];
    const { changed } = applyBulkPlayedState(fresh, () => true, true, NOW + 1, () => false, undefined, restored);
    assert.deepEqual(changed.map((e) => [e.positionMs, e.isPlayed]), [[HOUR, true]]);
  });

  it('gPodder hears new, then play at the place given back; new alone for a reset', () => {
    const { changed } = applyBulkPlayedState(library, () => true, false, NOW + 1, () => false, live, restored);
    const actions = buildPlayedStateActions(changed, new Map([['pod', PODCAST]]), false, NOW + 1);
    assert.deepEqual(
      actions.map((a) => [a.id, a.action, a.position]),
      [
        ['sync_new_marked', 'new', undefined],
        ['sync_play_marked', 'play', 600],
        ['sync_new_played', 'new', undefined],
        ['sync_new_started', 'new', undefined],
        ['sync_new_live', 'new', undefined],
      ]
    );
  });

  it('the confirmation names the places it gives back, and only when there are some (round 1, Astra F10)', () => {
    const live = "The one you're listening to keeps its place unless it's nearly finished.";
    assert.equal(markEpisodesConfirmation(3, false).message, `Episodes start over. ${live}`);
    assert.equal(
      markEpisodesConfirmation(3, false, 1).message,
      `Episodes start over, but 1 you marked played gets its place back. ${live}`
    );
    assert.equal(
      markEpisodesConfirmation(3, false, 2).message,
      `Episodes start over, but 2 you marked played get their place back. ${live}`
    );
    assert.equal(markEpisodesConfirmation(3, false, 2).title, 'Mark 3 episodes unplayed?');
    assert.match(markEpisodesConfirmation(3, true, 2).message, /^Resume positions reset/);
  });
});

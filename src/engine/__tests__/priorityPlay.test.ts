import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { priorityValueOf } from '../library/podcastPriority';
import {
  createBuiltInPlaylists,
  DEFAULT_SMART_RULES,
  evaluatePlaylist,
  UNPLAYED_PLAYLIST_ID,
} from '../playlists/smartPlaylistEngine';
import { planPlaylistStart } from '../playback/playlistQueue';
import { applyQueueEdit, EMPTY_QUEUE_EDITS } from '../playback/queueEdits';
import {
  NextEpisodeInput,
  refreshedUpcomingQueue,
  resolveNextEpisode,
  upNextQueue,
} from '../playback/queueSelection';
import { resolveContinuousNext } from '../playback/showContinuation';
import {
  DEFAULT_PODCAST_SETTINGS,
  Episode,
  Playlist,
  PlaylistSortOrder,
  Podcast,
} from '../../models/types';

// Priority Play puts higher-priority shows first. Within a level, the list keeps its own
// order, so with every show at the same level, Priority Play follows the list.

const NOW = 1_800_000_000_000;
const DAY_MS = 86_400_000;
const MAX_STEPS = 10;

function makePodcast(id: string, priority = DEFAULT_PODCAST_SETTINGS.priority): Podcast {
  return {
    id,
    feedUrl: `https://${id}.example/feed.xml`,
    title: id,
    author: '',
    description: '',
    artworkUrl: '',
    categories: [],
    explicit: false,
    lastRefreshedAt: 0,
    subscribedAt: 0,
    settings: { ...DEFAULT_PODCAST_SETTINGS, priority },
  };
}

function makeEpisode(id: string, podcastId: string, ageDays: number): Episode {
  return {
    id,
    podcastId,
    guid: id,
    title: id,
    description: '',
    pubDate: NOW - ageDays * DAY_MS,
    durationMs: 60_000,
    positionMs: 0,
    mediaUrl: `https://cdn.example/${id}.mp3`,
    mediaType: 'audio',
    mimeType: 'audio/mpeg',
    fileSizeBytes: 1,
    isPlayed: false,
    isStarred: false,
    downloadStatus: 'not_downloaded',
    downloadProgress: 0,
    chapters: [],
    bookmarks: [],
    addedAt: NOW,
  };
}

function builtIn(id: string, sortOrder?: PlaylistSortOrder): Playlist {
  const playlist = createBuiltInPlaylists().find((pl) => pl.id === id);
  assert.ok(playlist, id);
  return sortOrder ? { ...playlist, sortOrder } : playlist;
}

const markPlayed = (episodes: Episode[], ids: readonly string[]) =>
  episodes.map((ep) => (ids.includes(ep.id) ? { ...ep, isPlayed: true } : ep));

function nextInput(
  playlist: Playlist,
  episodes: Episode[],
  podcastsById: Record<string, Podcast>,
  currentEpisodeId: string,
  queueIds: readonly string[]
): NextEpisodeInput {
  return {
    currentEpisodeId,
    queueIds,
    queueEdits: EMPTY_QUEUE_EDITS,
    activePlaylist: playlist,
    episodes,
    podcastsById,
    priorityPlay: true,
    allowLoop: false,
    loopLists: false,
    nowMs: NOW,
  };
}

/** Plays from `startId` and lets each episode finish, as completion does. */
function playThrough(
  playlist: Playlist,
  episodes: Episode[],
  podcastsById: Record<string, Podcast>,
  startId: string,
  queueIds: readonly string[]
): string[] {
  const order = [startId];
  let input = nextInput(playlist, episodes, podcastsById, startId, queueIds);
  for (let i = 0; i < MAX_STEPS; i++) {
    const finished = { ...input, episodes: markPlayed(input.episodes, [input.currentEpisodeId]) };
    const next = resolveNextEpisode(finished);
    if (!next.nextId) break;
    order.push(next.nextId);
    input = { ...finished, currentEpisodeId: next.nextId, queueIds: next.queueIds };
  }
  return order;
}

/** A, B, C, D from oldest to newest, one show each. */
const EPISODES = [
  makeEpisode('A', 'a', 4),
  makeEpisode('B', 'b', 3),
  makeEpisode('C', 'c', 2),
  makeEpisode('D', 'd', 1),
];

function shows(bPriority = DEFAULT_PODCAST_SETTINGS.priority): Record<string, Podcast> {
  return {
    a: makePodcast('a'),
    b: makePodcast('b', bPriority),
    c: makePodcast('c'),
    d: makePodcast('d'),
  };
}

/** `playPlaylist`'s plan: with `startEpisodeId`, the listener tapped that row. */
function startOf(
  playlist: Playlist,
  podcastsById: Record<string, Podcast>,
  episodes: Episode[] = EPISODES,
  startEpisodeId?: string
) {
  const plan = planPlaylistStart({
    playlist,
    list: evaluatePlaylist(playlist, episodes, podcastsById, NOW),
    podcastsById,
    priorityPlay: true,
    startEpisodeId,
    inLibrary: () => true,
  });
  assert.ok(plan);
  return plan;
}

describe('Priority Play follows the list within a level', () => {
  const oldest = builtIn(UNPLAYED_PLAYLIST_ID, 'oldest_first');

  it('all Normal on Oldest: starts at A; C finishing plays D, and Previous returns to C', () => {
    assert.deepEqual(startOf(oldest, shows()), { startId: 'A', queueIds: ['A', 'B', 'C', 'D'] });
    // A tap on C starts at its place: A and B count as passed (P8).
    const plan = startOf(oldest, shows(), EPISODES, 'C');
    assert.deepEqual(plan, { startId: 'C', queueIds: ['A', 'B', 'C', 'D'] });
    const finished = nextInput(oldest, markPlayed(EPISODES, ['C']), shows(), 'C', plan.queueIds);
    const next = resolveNextEpisode(finished);
    assert.equal(next.nextId, 'D');
    // Previous plays the entry before the current one: C stays right before D.
    assert.equal(next.queueIds[next.queueIds.indexOf('D') - 1], 'C');
    // With Loop Lists off, the passed A and B do not play.
    assert.deepEqual(playThrough(oldest, EPISODES, shows(), plan.startId, plan.queueIds), [
      'C',
      'D',
    ]);
  });

  it('no tap, all Normal, A played: the start is B at its own place', () => {
    // A smart list that keeps played episodes, so the played A is still listed.
    const anyStatus = { ...DEFAULT_SMART_RULES, playStatus: 'any' as const };
    const everything = { ...oldest, rules: anyStatus };
    const heard = markPlayed(EPISODES, ['A']);
    assert.deepEqual(startOf(everything, shows(), heard), {
      startId: 'B',
      queueIds: ['A', 'B', 'C', 'D'],
    });
  });

  it('a sort change during play: the next pick follows the new order', () => {
    const newest = builtIn(UNPLAYED_PLAYLIST_ID, 'newest_first');
    const input = nextInput(newest, EPISODES, shows(), 'A', ['A', 'B', 'C', 'D']);
    const next = resolveNextEpisode(input);
    assert.equal(next.nextId, 'D');
    assert.deepEqual(next.queueIds, ['A', 'D', 'C', 'B']);
  });

  it('B is High on Oldest: B starts, then A, C and D in list order', () => {
    const podcastsById = shows(priorityValueOf('high'));
    const plan = startOf(oldest, podcastsById);
    assert.deepEqual(plan, { startId: 'B', queueIds: ['B', 'A', 'C', 'D'] });
    assert.deepEqual(playThrough(oldest, EPISODES, podcastsById, plan.startId, plan.queueIds), [
      'B',
      'A',
      'C',
      'D',
    ]);
  });

  it('B is High, tap C: B plays right after C; A, at C\'s level, counts as passed', () => {
    const podcastsById = shows(priorityValueOf('high'));
    const plan = startOf(oldest, podcastsById, EPISODES, 'C');
    assert.deepEqual(plan, { startId: 'C', queueIds: ['A', 'C', 'B', 'D'] });
    assert.deepEqual(playThrough(oldest, EPISODES, podcastsById, plan.startId, plan.queueIds), [
      'C',
      'B',
      'D',
    ]);
  });

  it('Starred from one show, Loop Lists off: B, then C, then stop, with no replays', () => {
    const starred = builtIn('pl_starred');
    const episodes = [
      { ...makeEpisode('A', 'a', 1), isStarred: true },
      { ...makeEpisode('B', 'a', 2), isStarred: true },
      { ...makeEpisode('C', 'a', 3), isStarred: true },
    ];
    const podcastsById = { a: makePodcast('a') };
    const list = evaluatePlaylist(starred, episodes, podcastsById, NOW);
    assert.deepEqual(
      list.map((e) => e.id),
      ['A', 'B', 'C']
    );
    // The listener plays B from the Starred queue (Up Next keeps the queue).
    assert.deepEqual(playThrough(starred, episodes, podcastsById, 'B', ['A', 'B', 'C']), [
      'B',
      'C',
    ]);
    // A tap on B in the list, with A heard before or not: A is passed, never replayed.
    for (const listed of [episodes, markPlayed(episodes, ['A'])]) {
      const plan = startOf(starred, podcastsById, listed, 'B');
      assert.deepEqual(plan, { startId: 'B', queueIds: ['A', 'B', 'C'] });
      assert.deepEqual(playThrough(starred, listed, podcastsById, plan.startId, plan.queueIds), [
        'B',
        'C',
      ]);
    }
  });

  it('the Unplayed fallback after a show runs out: all Normal on Oldest, the oldest first', () => {
    const episodes = [
      makeEpisode('S', 's', 0),
      makeEpisode('N', 'n', 1),
      makeEpisode('M', 'm', 3),
      makeEpisode('O', 'o', 5),
    ];
    const podcastsById = {
      s: makePodcast('s'),
      n: makePodcast('n'),
      m: makePodcast('m'),
      o: makePodcast('o'),
    };
    // Show context: no active playlist, and the show's queue ends with S.
    const fromShow = (sortOrder: PlaylistSortOrder) =>
      resolveContinuousNext(
        {
          ...nextInput(builtIn(UNPLAYED_PLAYLIST_ID), episodes, podcastsById, 'S', ['S']),
          activePlaylist: undefined,
        },
        { playlists: [builtIn(UNPLAYED_PLAYLIST_ID, sortOrder)] }
      );
    const oldestFirst = fromShow('oldest_first');
    assert.equal(oldestFirst.nextId, 'O');
    assert.deepEqual(oldestFirst.appendedIds, ['O', 'M', 'N']);
    assert.equal(fromShow('newest_first').nextId, 'N');
  });
});

describe('Loop Lists and Up Next follow the Priority Play order (Q1–Q3)', () => {
  const newest = builtIn(UNPLAYED_PLAYLIST_ID, 'newest_first');
  const podcastsById = { a: makePodcast('a') };
  // Newest first: A, B, C, all from one Normal show.
  const abc = [makeEpisode('A', 'a', 1), makeEpisode('B', 'a', 2), makeEpisode('C', 'a', 3)];

  it('after a wrap, the played entries Loop Lists keeps return to their places (Q1)', () => {
    const looping = (input: NextEpisodeInput) => ({ ...input, allowLoop: true, loopLists: true });
    // A and B finished; Next on C before it is marked played wraps to A.
    const heard = markPlayed(abc, ['A', 'B']);
    const atC = nextInput(newest, heard, podcastsById, 'C', ['A', 'B', 'C']);
    const wrap = resolveNextEpisode(looping(atC));
    assert.equal(wrap.nextId, 'A');
    assert.equal(wrap.looped, true);
    const fromA = { ...nextInput(newest, heard, podcastsById, 'A', wrap.queueIds), wrapped: true };
    assert.equal(resolveNextEpisode(looping(fromA)).nextId, 'B');
  });

  it('an order change while A plays: Up Next takes Next\'s queue (Q2)', () => {
    const oldest = builtIn(UNPLAYED_PLAYLIST_ID, 'oldest_first');
    const input = nextInput(oldest, abc, podcastsById, 'A', ['A', 'B', 'C']);
    assert.deepEqual(upNextQueue(input), ['A', 'C', 'B']);
    assert.equal(resolveNextEpisode(input).nextId, 'C');
  });

  it('Previous: Up Next takes Next\'s queue, so a Top show comes first (Q3)', () => {
    const withTop = { ...podcastsById, top: makePodcast('top', priorityValueOf('top')) };
    const episodes = [...abc.slice(0, 2), makeEpisode('H', 'top', 3)];
    const plan = startOf(newest, withTop, episodes, 'B');
    assert.deepEqual(plan, { startId: 'B', queueIds: ['A', 'B', 'H'] });
    // Previous goes back to A, and the queue stays as it was.
    const input = nextInput(newest, episodes, withTop, 'A', plan.queueIds);
    assert.deepEqual(upNextQueue(input), ['A', 'H', 'B']);
    assert.equal(resolveNextEpisode(input).nextId, 'H');
  });

  it('the store commits that queue whenever the current episode or the order changes (R1)', () => {
    const root = path.resolve(__dirname, '../../..');
    const storeSrc = fs.readFileSync(path.join(root, 'src/store/usePineStore.ts'), 'utf8');
    const between = (from: string, to: string) => {
      const start = storeSrc.indexOf(from);
      assert.ok(start !== -1, from);
      return storeSrc.slice(start, storeSrc.indexOf(to, start));
    };
    const commit = between('const commitRefreshedQueue = () => {', '\n  };');
    assert.ok(commit.includes('upNextQueue(input)'));
    // Every queue with a current episode, not only Priority Play's (R4).
    assert.ok(!commit.includes('priorityPlay') && !commit.includes('isSmart'));
    assert.ok(commit.includes('queueEpisodeIds: queueIds'));
    assert.ok(commit.includes('scheduleSessionSave();'));
    const update = between('updatePlaylist: async (playlistId, patch) => {', 'deletePlaylist:');
    const written = update.indexOf('await PineDatabase.upsertPlaylist(updated);');
    const committed = update.indexOf('commitRefreshedQueue();');
    assert.ok(written !== -1 && committed > written, 'commits after the playlist is saved');
    assert.ok(update.includes('updated.sortOrder !== live.sortOrder'));
    assert.ok(update.includes('playlistId === get().playback.activePlaylistId'));
    // Every successful play commits it: starts, Up Next taps, Previous, advances and wraps.
    const play = between('playEpisode: async (episodeId, options) => {', 'playEpisodeClip:');
    const current = play.indexOf('currentEpisodeId: episodeId,');
    const refreshed = play.indexOf('commitRefreshedQueue();');
    assert.ok(current !== -1 && refreshed > current);
    assert.ok(refreshed < play.indexOf('cleanupReplacedEpisode(replacedId'));
    const previous = between('playPreviousEpisode: async () => {', 'setPlaybackSpeed:');
    assert.ok(!previous.includes('commitRefreshedQueue'), 'playEpisode covers Previous');
    const level = between('setPodcastPriorityLevel: async (podcastId, level) => {', '\n    },');
    assert.ok(level.indexOf('commitRefreshedQueue();') > level.indexOf('await get()'));
  });
});

/** A manual playlist: the listener's own list, in the listener's order. */
function manualPlaylist(ids: string[]): Playlist {
  return {
    ...builtIn('pl_starred'),
    id: 'pl_mix',
    isBuiltIn: false,
    isSmart: false,
    sortOrder: 'manual',
    manualEpisodeIds: ids,
  };
}

/** A to D in one show, newest first. Play Next X while A plays, then a tap on C in Up Next. */
const PASSED_PIN_QUEUES = (() => {
  const show = { s: makePodcast('s') };
  const episodes = ['A', 'B', 'C', 'D', 'X'].map((id, i) => makeEpisode(id, 's', i + 1));
  const pinned = applyQueueEdit(['A', 'B', 'C', 'D'], 'A', EMPTY_QUEUE_EDITS, {
    kind: 'play_next',
    episodeId: 'X',
  });
  const manual = manualPlaylist(['A', 'B', 'C', 'D']);
  const unplayed = builtIn(UNPLAYED_PLAYLIST_ID);
  const tappedC = (playlist: Playlist | undefined, priorityPlay: boolean): NextEpisodeInput => ({
    ...nextInput(unplayed, episodes, show, 'C', pinned.queue),
    activePlaylist: playlist,
    queueEdits: pinned.edits,
    priorityPlay,
  });
  return [
    { name: 'a show queue', input: tappedC(undefined, true) },
    { name: 'a manual playlist with Priority Play', input: tappedC(manual, true) },
    { name: 'a manual playlist without Priority Play', input: tappedC(manual, false) },
    { name: 'a smart list without Priority Play', input: tappedC(unplayed, false) },
  ];
})();

/**
 * Manual playlist [A, B, C] from show m, with Priority Play on. Codex F1: X, from show o, got
 * Play Next while A played; A and X finished (X's pin is used up), and B plays. GLM F1: A was
 * taken out of the playlist while it played; it finished, and B plays.
 */
const KEPT_HISTORY = (() => {
  const shows = { m: makePodcast('m'), o: makePodcast('o') };
  const abc = ['A', 'B', 'C'].map((id, i) => makeEpisode(id, 'm', i + 1));
  const atB = (playlist: Playlist, episodes: Episode[], queueIds: string[]) =>
    nextInput(playlist, episodes, shows, 'B', queueIds);
  const withX = markPlayed([...abc, makeEpisode('X', 'o', 9)], ['A', 'X']);
  const outsidePin = atB(manualPlaylist(['A', 'B', 'C']), withX, ['A', 'X', 'B', 'C']);
  const takenOut = atB(manualPlaylist(['B', 'C']), markPlayed(abc, ['A']), ['A', 'B', 'C']);
  return [outsidePin, takenOut];
})();

describe('the history stays as stored; only the upcoming part is refreshed (R7)', () => {
  const [outsidePin, takenOut] = KEPT_HISTORY;
  const previousOf = (queue: string[], currentId: string) => queue[queue.indexOf(currentId) - 1];

  it('Codex F1: Previous plays the outside Play Next episode, and Next plays C', () => {
    // The merge drops X: it is neither in the playlist nor placed any more.
    assert.deepEqual(refreshedUpcomingQueue(outsidePin), ['A', 'B', 'C']);
    const queue = upNextQueue(outsidePin);
    assert.deepEqual(queue, ['A', 'X', 'B', 'C']);
    assert.equal(previousOf(queue, 'B'), 'X');
    assert.equal(resolveNextEpisode({ ...outsidePin, queueIds: queue }).nextId, 'C');
  });

  it('GLM F1: a just-finished episode that left the list stays in the history', () => {
    assert.deepEqual(refreshedUpcomingQueue(takenOut), ['B', 'C']);
    const queue = upNextQueue(takenOut);
    assert.deepEqual(queue, ['A', 'B', 'C']);
    assert.equal(previousOf(queue, 'B'), 'A');
    // Loop Lists still never wraps to an entry taken out of a manual playlist (round 7).
    const atEnd = { ...takenOut, currentEpisodeId: 'C', queueIds: queue };
    const looping = { ...atEnd, episodes: markPlayed(takenOut.episodes, ['B', 'C']) };
    assert.equal(resolveNextEpisode({ ...looping, allowLoop: true, loopLists: true }).nextId, 'B');
  });

  it('a returned pin shows once, in the upcoming part', () => {
    for (const { input } of PASSED_PIN_QUEUES) {
      const queue = upNextQueue(input);
      assert.equal(queue.filter((id) => id === 'X').length, 1);
      assert.ok(queue.indexOf('X') > queue.indexOf(input.currentEpisodeId));
    }
  });

  it('a current episode outside the stored queue commits the effective queue', () => {
    const outside = { ...takenOut, currentEpisodeId: 'Z' };
    assert.deepEqual(upNextQueue(outside), refreshedUpcomingQueue(outside));
  });
});

describe('every queue shows a passed Play Next pin where it plays (R4)', () => {
  for (const { name, input } of PASSED_PIN_QUEUES) {
    it(`${name}: X plays right after C, and Up Next shows it there`, () => {
      assert.deepEqual(input.queueIds, ['A', 'X', 'B', 'C', 'D']);
      assert.deepEqual(upNextQueue(input), ['A', 'B', 'C', 'X', 'D']);
      assert.equal(resolveNextEpisode(input).nextId, 'X');
    });
  }
});

describe('turning Priority Play on reorders Up Next (R5)', () => {
  it('Unplayed stored newest first [A, B, C], now on Oldest: Up Next becomes [A, C, B]', () => {
    const abc = [makeEpisode('A', 'n', 1), makeEpisode('B', 'n', 2), makeEpisode('C', 'n', 3)];
    const oldest = builtIn(UNPLAYED_PLAYLIST_ID, 'oldest_first');
    const input = nextInput(oldest, abc, { n: makePodcast('n') }, 'A', ['A', 'B', 'C']);
    assert.deepEqual(upNextQueue(input), ['A', 'C', 'B']);
    assert.deepEqual(upNextQueue({ ...input, priorityPlay: false }), ['A', 'B', 'C']);
  });

  it('the store commits Up Next after a Priority Play change is saved', () => {
    const root = path.resolve(__dirname, '../../..');
    const storeSrc = fs.readFileSync(path.join(root, 'src/store/usePineStore.ts'), 'utf8');
    const start = storeSrc.indexOf('updateGlobalSettings: async (patch) => {');
    assert.ok(start !== -1);
    const body = storeSrc.slice(start, start + 3000);
    const saved = body.indexOf('await PineDatabase.saveSettings(next);');
    const guard = body.indexOf('patch.priorityPlay !== prev.priorityPlay');
    assert.ok(saved !== -1 && guard > saved);
    assert.ok(body.indexOf('commitRefreshedQueue();', guard) > guard);
  });
});

describe('Up Next agrees with Next after every change (R1, R2)', () => {
  const newest = builtIn(UNPLAYED_PLAYLIST_ID, 'newest_first');
  const normal = makePodcast('n');
  const top = makePodcast('top', priorityValueOf('top'));

  /** The queue the store commits, and Next from it is Next from the stored queue. */
  function committed(input: NextEpisodeInput): string[] {
    const queue = upNextQueue(input);
    const next = resolveNextEpisode({ ...input, queueIds: queue }).nextId;
    assert.equal(next, queue[queue.indexOf(input.currentEpisodeId) + 1] ?? null);
    assert.equal(next, resolveNextEpisode(input).nextId);
    return queue;
  }

  // Newest first: A, B, C (Normal), then H (Top, oldest).
  const abch = [
    makeEpisode('A', 'n', 1),
    makeEpisode('B', 'n', 2),
    makeEpisode('C', 'n', 3),
    makeEpisode('H', 'top', 4),
  ];
  const tapEarlier = (() => {
    const plan = startOf(newest, { n: normal, top }, abch, 'C');
    assert.deepEqual(plan.queueIds, ['A', 'B', 'C', 'H']);
    // Then a tap on A, an earlier Up Next row (same queue).
    return nextInput(newest, abch, { n: normal, top }, 'A', plan.queueIds);
  })();

  it('a tap on an earlier Up Next row: the Top show comes next', () => {
    assert.deepEqual(committed(tapEarlier), ['A', 'H', 'B', 'C']);
  });

  // Tap B in newest [A, B, H]; B and H finish; Loop Lists wraps to A.
  const abh = [makeEpisode('A', 'n', 1), makeEpisode('B', 'n', 2), makeEpisode('H', 'top', 3)];
  const wrapped = (() => {
    const plan = startOf(newest, { n: normal, top }, abh, 'B');
    assert.deepEqual(plan.queueIds, ['A', 'B', 'H']);
    const heard = markPlayed(abh, ['B', 'H']);
    const loop = { allowLoop: true, loopLists: true };
    const atH = { ...nextInput(newest, heard, { n: normal, top }, 'H', plan.queueIds), ...loop };
    const wrap = resolveNextEpisode(atH);
    assert.equal(wrap.nextId, 'A');
    assert.equal(wrap.looped, true);
    return { ...atH, currentEpisodeId: 'A', queueIds: wrap.queueIds, wrapped: true };
  })();

  it('a Loop Lists wrap after a tapped start: A, then the Top show', () => {
    assert.deepEqual(committed(wrapped), ['A', 'H', 'B']);
  });

  // Newest first: A (Top), C (an old stored 200), B (Top). Start at A; B then drops to Normal.
  const levelChange = (() => {
    const shows = { a: top, b: makePodcast('b', priorityValueOf('top')), c: makePodcast('c', 200) };
    const acb = [makeEpisode('A', 'a', 1), makeEpisode('C', 'c', 2), makeEpisode('B', 'b', 3)];
    const plan = startOf(newest, shows, acb);
    assert.deepEqual(plan, { startId: 'A', queueIds: ['A', 'B', 'C'] });
    const lowered = { ...shows, b: makePodcast('b', priorityValueOf('normal')) };
    return nextInput(newest, acb, lowered, 'A', plan.queueIds);
  })();

  it('a level change while playing: C, now level with B and newer, comes next', () => {
    assert.deepEqual(committed(levelChange), ['A', 'C', 'B']);
  });

  // Start A, Play Next X, then a tap on B in [A, X, B, C]; then Unplayed Order goes to Oldest.
  // X is behind the current one.
  const abcx = [...abch.slice(0, 3), makeEpisode('X', 'n', 5)];
  const oldest = builtIn(UNPLAYED_PLAYLIST_ID, 'oldest_first');
  const passedPin = {
    ...nextInput(oldest, abcx, { n: normal }, 'B', ['A', 'X', 'B', 'C']),
    queueEdits: { pinnedIds: ['X'], appendedIds: [], removedIds: [] },
  };

  it('a passed Play Next pin plays right after the current one (R2)', () => {
    assert.deepEqual(committed(passedPin), ['A', 'B', 'X', 'C']);
    assert.equal(resolveNextEpisode(passedPin).nextId, 'X');
  });

  it('a refreshed queue refreshed again stays the same, with the same next pick (R2)', () => {
    const pinsBothWays = {
      ...passedPin,
      queueIds: ['A', 'X', 'B', 'P', 'C'],
      episodes: [...passedPin.episodes, makeEpisode('P', 'n', 6)],
      queueEdits: { pinnedIds: ['X', 'P'], appendedIds: [], removedIds: [] },
    };
    const editedQueue = {
      ...tapEarlier,
      queueIds: ['A', 'B', 'C', 'H', 'Z'],
      episodes: [...abch, makeEpisode('Z', 'n', 7)],
      queueEdits: { pinnedIds: [], appendedIds: ['Z'], removedIds: ['C'] },
    };
    const fixtures = [
      tapEarlier,
      wrapped,
      levelChange,
      passedPin,
      pinsBothWays,
      editedQueue,
      ...PASSED_PIN_QUEUES.map(({ input }) => input),
    ];
    // The committed shape (R7) and the effective queue Next picks from both hold.
    for (const refresh of [upNextQueue, refreshedUpcomingQueue]) {
      for (const input of [...fixtures, ...KEPT_HISTORY]) {
        const once = refresh(input);
        const again = { ...input, queueIds: once };
        assert.deepEqual(refresh(again), once);
        assert.equal(resolveNextEpisode(again).nextId, resolveNextEpisode(input).nextId);
      }
    }
    assert.deepEqual(upNextQueue(pinsBothWays), ['A', 'B', 'P', 'X', 'C']);
    assert.deepEqual(upNextQueue(editedQueue), ['A', 'H', 'B', 'Z']);
  });
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import ts from 'typescript';
import {
  comparePodcastsByPriority,
  DEFAULT_PRIORITY_LEVEL,
  DEFAULT_PRIORITY_VALUE,
  isPriorityOnlyPatch,
  LOWER_PRIORITY,
  PodcastPriorityLevel,
  PRIORITY_LEVELS,
  priorityLabelOf,
  priorityLevelOf,
  priorityRank,
  priorityStepLabel,
  priorityValueOf,
  RAISE_PRIORITY,
  stepPriority,
} from '../library/podcastPriority';
import {
  PLAYLIST_SORT_LABELS,
  PLAYLIST_SORT_OPTIONS,
  playlistSortLabel,
  UNPLAYED_ORDER_OPTIONS,
  unplayedOrderLabel,
  unplayedSortOrderFor,
} from '../playlists/playlistSortOptions';
import {
  sortByPriorityKeepingOrder,
  sortEpisodesForPlaylist,
} from '../playlists/smartPlaylistEngine';
import { selectDuePodcasts } from '../refresh/adaptiveScheduler';
import { parsePodcastFeedXml } from '../parser/feedParser';
import {
  DEFAULT_PODCAST_SETTINGS,
  Episode,
  PlaylistSortOrder,
  Podcast,
} from '../../models/types';

const NOW = 1_800_000_000_000;
const DAY_MS = 86_400_000;

function makePodcast(id: string, title: string, priority?: number): Podcast {
  return {
    id,
    feedUrl: `https://${id}.example/feed.xml`,
    title,
    author: '',
    description: '',
    artworkUrl: '',
    categories: [],
    explicit: false,
    lastRefreshedAt: 0,
    subscribedAt: 0,
    settings: { ...DEFAULT_PODCAST_SETTINGS, ...(priority === undefined ? {} : { priority }) },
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

const readStoreSource = () =>
  fs.readFileSync(path.resolve(__dirname, '../../..', 'src/store/usePineStore.ts'), 'utf8');
const byId = (podcasts: Podcast[]) => Object.fromEntries(podcasts.map((p) => [p.id, p]));
const value = (level: PodcastPriorityLevel) => priorityValueOf(level);

describe('podcast priority levels', () => {
  it('stores Top to Last as 1 to 7 with plain labels', () => {
    assert.deepEqual(
      PRIORITY_LEVELS.map(({ level, label, value: v }) => [level, label, v]),
      [
        ['top', 'Top', 1],
        ['high', 'High', 2],
        ['medium_high', 'Medium High', 3],
        ['medium', 'Medium', 4],
        ['normal', 'Normal', 5],
        ['low', 'Low', 6],
        ['last', 'Last', 7],
      ]
    );
    for (const info of PRIORITY_LEVELS) {
      assert.equal(priorityValueOf(info.level), info.value);
      assert.equal(priorityLabelOf(info.level), info.label);
    }
  });

  it('defaults every show to Normal (5)', () => {
    assert.equal(DEFAULT_PRIORITY_LEVEL, 'normal');
    assert.equal(DEFAULT_PRIORITY_VALUE, 5);
    assert.equal(DEFAULT_PODCAST_SETTINGS.priority, DEFAULT_PRIORITY_VALUE);
  });

  it('reads 1–7 as their level and every other stored number as Normal', () => {
    for (const info of PRIORITY_LEVELS) assert.equal(priorityLevelOf(info.value), info.level);
    for (const raw of [undefined, null, 0, 8, 10, 25, 30, 50, 100, 200, 999, -1, 2.5, NaN]) {
      assert.equal(priorityLevelOf(raw), 'normal', `stored ${raw}`);
    }
  });

  it('ranks shows and settings 1–7; a missing show ranks as Normal', () => {
    assert.equal(priorityRank(makePodcast('a', 'A', 1)), 1);
    assert.equal(priorityRank({ priority: 7 }), 7);
    assert.equal(priorityRank(makePodcast('b', 'B', 100)), 5);
    assert.equal(priorityRank(makePodcast('c', 'C', 30)), 5);
    assert.equal(priorityRank(undefined), 5);
    const ranks = PRIORITY_LEVELS.map((info) => priorityRank({ priority: info.value }));
    assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b));
  });

  it('steps one level at a time and holds at Top and Last', () => {
    assert.equal(stepPriority('normal', RAISE_PRIORITY), 'medium');
    assert.equal(stepPriority('normal', LOWER_PRIORITY), 'low');
    assert.equal(stepPriority('high', RAISE_PRIORITY), 'top');
    assert.equal(stepPriority('top', RAISE_PRIORITY), 'top');
    assert.equal(stepPriority('low', LOWER_PRIORITY), 'last');
    assert.equal(stepPriority('last', LOWER_PRIORITY), 'last');
  });

  it('labels raise and lower buttons with the level they move to', () => {
    assert.equal(priorityStepLabel('Daily', 'medium', RAISE_PRIORITY), 'Raise Daily to Medium High');
    assert.equal(priorityStepLabel('Daily', 'normal', LOWER_PRIORITY), 'Lower Daily to Low');
    assert.equal(priorityStepLabel('Daily', 'top', RAISE_PRIORITY), 'Raise Daily');
    assert.equal(priorityStepLabel('Daily', 'last', LOWER_PRIORITY), 'Lower Daily');
  });

  it('sorts the Podcasts tab by level, then title A–Z', () => {
    const shows = [
      makePodcast('z', 'Zed', value('normal')),
      makePodcast('old', 'Old Order', 10),
      makePodcast('top', 'Top Show', value('top')),
      makePodcast('a', 'Alpha', value('normal')),
      makePodcast('last', 'Bottom', value('last')),
    ];
    assert.deepEqual(
      [...shows].sort(comparePodcastsByPriority).map((p) => p.id),
      ['top', 'a', 'old', 'z', 'last']
    );
  });
});

describe('priority sorts in playlists and refresh', () => {
  const top = makePodcast('top', 'Top Show', value('top'));
  const normal = makePodcast('normal', 'Normal Show');
  const legacyDefault = makePodcast('legacy100', 'Legacy Default', 100);
  const legacyOrder = makePodcast('legacy30', 'Legacy Order', 30);
  const last = makePodcast('last', 'Last Show', value('last'));
  const podcastsById = byId([top, normal, legacyDefault, legacyOrder, last]);

  it('priority_then_newest: Top before Normal before Last, newest first within a level', () => {
    const episodes = [
      makeEpisode('last_new', 'last', 0),
      makeEpisode('normal_old', 'normal', 9),
      makeEpisode('top_old', 'top', 8),
      makeEpisode('legacy100_mid', 'legacy100', 4),
      makeEpisode('normal_new', 'normal', 1),
      makeEpisode('legacy30_new', 'legacy30', 2),
      makeEpisode('top_new', 'top', 3),
    ];
    const sorted = sortEpisodesForPlaylist(episodes, 'priority_then_newest', podcastsById);
    assert.deepEqual(
      sorted.map((e) => e.id),
      ['top_new', 'top_old', 'normal_new', 'legacy30_new', 'legacy100_mid', 'normal_old', 'last_new']
    );
  });

  it('podcast_title: show name A–Z, newest first within a show', () => {
    const episodes = [
      makeEpisode('normal_old', 'normal', 5),
      makeEpisode('last_ep', 'last', 0),
      makeEpisode('normal_new', 'normal', 1),
      makeEpisode('legacy100_ep', 'legacy100', 2),
    ];
    const sorted = sortEpisodesForPlaylist(episodes, 'podcast_title', podcastsById);
    assert.deepEqual(
      sorted.map((e) => e.id),
      ['last_ep', 'legacy100_ep', 'normal_new', 'normal_old']
    );
  });

  it('sorts equal keys by episode id, whatever the library order', () => {
    const first = { ...makeEpisode('ep_b', 'normal', 2), durationMs: 60_000 };
    const second = { ...makeEpisode('ep_a', 'legacy100', 2), durationMs: 60_000 };
    const orders: PlaylistSortOrder[] = [
      'newest_first',
      'oldest_first',
      'priority_then_newest',
      'priority_then_oldest',
      'shortest_first',
      'longest_first',
      'podcast_title',
    ];
    for (const order of orders) {
      const forward = sortEpisodesForPlaylist([first, second], order, podcastsById);
      const backward = sortEpisodesForPlaylist([second, first], order, podcastsById);
      assert.deepEqual(forward.map((e) => e.id), backward.map((e) => e.id), order);
    }
    const newest = sortEpisodesForPlaylist([first, second], 'newest_first', podcastsById);
    assert.deepEqual(newest.map((e) => e.id), ['ep_a', 'ep_b']);
  });

  it('Priority Play order: Top, Normal, Last, and the input order within a level', () => {
    // Input order is the list's own order (any sort); the dates do not matter here.
    const episodes = [
      makeEpisode('normal_1', 'normal', 1),
      makeEpisode('last_1', 'last', 0),
      makeEpisode('legacy30_1', 'legacy30', 9),
      makeEpisode('top_1', 'top', 5),
      makeEpisode('legacy100_1', 'legacy100', 2),
      makeEpisode('normal_2', 'normal', 7),
      makeEpisode('top_2', 'top', 3),
    ];
    assert.deepEqual(
      sortByPriorityKeepingOrder(episodes, podcastsById).map((e) => e.id),
      ['top_1', 'top_2', 'normal_1', 'legacy30_1', 'legacy100_1', 'normal_2', 'last_1']
    );
    const reversed = [...episodes].reverse();
    assert.deepEqual(
      sortByPriorityKeepingOrder(reversed, podcastsById).map((e) => e.id),
      ['top_2', 'top_1', 'normal_2', 'legacy100_1', 'legacy30_1', 'normal_1', 'last_1']
    );
    assert.deepEqual(
      sortByPriorityKeepingOrder(episodes, {}).map((e) => e.id),
      episodes.map((e) => e.id),
      'unknown shows are all Normal: the input order stays'
    );
  });

  it('refreshes due shows by level; an old stored number refreshes as Normal', () => {
    const due = (p: Podcast, lastRefreshedAt: number): Podcast => ({
      ...p,
      nextRefreshAt: NOW - 1,
      lastRefreshedAt,
    });
    const order = selectDuePodcasts(
      [due(last, 1), due(legacyDefault, 3), due(normal, 2), due(top, 9), due(legacyOrder, 4)],
      60,
      NOW
    );
    assert.deepEqual(
      order.map((p) => p.id),
      ['top', 'normal', 'legacy100', 'legacy30', 'last']
    );
  });
});

describe('new subscriptions start at Normal', () => {
  const repoRoot = path.resolve(__dirname, '../../..');

  it('a parsed feed carries the Normal default', () => {
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>T</title>
      <item><title>E</title><guid>g1</guid><enclosure url="https://cdn.example/e.mp3" type="audio/mpeg"/></item>
      </channel></rss>`;
    const { podcast } = parsePodcastFeedXml(xml, 'https://feed.example/rss');
    assert.equal(podcast.settings.priority, DEFAULT_PRIORITY_VALUE);
  });

  it('subscribeToFeed stores the Normal value, not an order-based number', () => {
    const storeSrc = fs.readFileSync(path.join(repoRoot, 'src/store/usePineStore.ts'), 'utf8');
    const start = storeSrc.indexOf('subscribeToFeed: async');
    assert.ok(start !== -1, 'subscribeToFeed must exist');
    const slice = storeSrc.slice(start, storeSrc.indexOf('await PineDatabase.upsertPodcast(podcast);', start));
    assert.ok(slice.includes('priority: DEFAULT_PRIORITY_VALUE,'));
    assert.ok(!storeSrc.includes('PODCAST_PRIORITY_STEP'));
    assert.ok(!storeSrc.includes('priority: 999'));
  });

  it('setPodcastPriorityLevel writes through updatePodcastSettings, so sync and backup carry it', () => {
    const storeSrc = fs.readFileSync(path.join(repoRoot, 'src/store/usePineStore.ts'), 'utf8');
    const start = storeSrc.indexOf('setPodcastPriorityLevel: async (podcastId, level) => {');
    assert.ok(start !== -1, 'setPodcastPriorityLevel must exist');
    const body = storeSrc.slice(start, start + 400);
    const saved = body.indexOf(
      'await get().updatePodcastSettings(podcastId, { priority: priorityValueOf(level) });'
    );
    assert.ok(saved !== -1);
    // Up Next follows the new level once it is saved (R1).
    assert.ok(body.indexOf('commitRefreshedQueue();') > saved);
  });
});

describe('a priority step leaves the player alone', () => {
  it('spots a priority-only patch', () => {
    assert.equal(isPriorityOnlyPatch({ priority: 2 }), true);
    assert.equal(isPriorityOnlyPatch({ priority: 2, playbackSpeed: 1.2 }), false);
    assert.equal(isPriorityOnlyPatch({ playbackSpeed: 1.2 }), false);
    assert.equal(isPriorityOnlyPatch({}), false);
  });

  it('updatePodcastSettings skips the playback-rule reapply for it', () => {
    const storeSrc = readStoreSource();
    const start = storeSrc.indexOf('updatePodcastSettings: async (podcastId, patch');
    assert.ok(start !== -1, 'updatePodcastSettings must exist');
    const reapply = storeSrc.indexOf('resolveEffectivePlaybackRules(', start);
    const guard = storeSrc.slice(start, reapply);
    assert.ok(
      guard.includes(
        'if (currentEp && currentEp.podcastId === podcastId && !isPriorityOnlyPatch(patch)) {'
      )
    );
  });
});

describe('Settings → Unplayed Order', () => {
  it('maps each choice to the Unplayed playlist sort order', () => {
    assert.deepEqual(
      UNPLAYED_ORDER_OPTIONS.map((o) => [o.label, unplayedSortOrderFor(o.order)]),
      [
        ['Newest', 'newest_first'],
        ['Oldest', 'oldest_first'],
        ['Alphabetical', 'podcast_title'],
        ['Priority', 'priority_then_newest'],
      ]
    );
  });

  it('shows the choice, or the sort-sheet name for an order chosen elsewhere', () => {
    assert.equal(unplayedOrderLabel('newest_first'), 'Newest');
    assert.equal(unplayedOrderLabel('podcast_title'), 'Alphabetical');
    assert.equal(unplayedOrderLabel('priority_then_newest'), 'Priority');
    assert.equal(unplayedOrderLabel('shortest_first'), 'Shortest First');
    assert.equal(unplayedOrderLabel('priority_then_oldest'), 'Priority, then Oldest');
  });

  it('shows Newest for an unknown stored order, never a blank row', () => {
    assert.equal(unplayedOrderLabel('bad_value' as PlaylistSortOrder), 'Newest');
  });

  it('reads only its own sort orders, never an inherited property (R6)', () => {
    for (const stored of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      assert.equal(unplayedOrderLabel(stored), 'Newest', stored);
      assert.equal(playlistSortLabel(stored), 'Newest First', stored);
    }
    assert.equal(playlistSortLabel('oldest_first'), 'Oldest First');
    assert.equal(playlistSortLabel('manual'), 'Manual Order');
  });

  it('shares one label per order with the playlist sort sheet', () => {
    assert.equal(PLAYLIST_SORT_LABELS.priority_then_newest, 'Priority, then Newest');
    assert.deepEqual(
      PLAYLIST_SORT_OPTIONS.map((o) => o.value),
      [
        'newest_first',
        'oldest_first',
        'priority_then_newest',
        'priority_then_oldest',
        'shortest_first',
        'longest_first',
        'podcast_title',
        'manual',
      ]
    );
  });
});

describe('Podcast Settings → Priority placement', () => {
  it('places Priority as the first section for both podcasts and imported media with valid row separators', () => {
    const filePath = path.resolve(__dirname, '../../..', 'src/app/podcast/[id]/settings.tsx');
    const settingsSrc = fs.readFileSync(filePath, 'utf8');
    const sourceFile = ts.createSourceFile(
      filePath,
      settingsSrc,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX
    );

    const tagNameOf = (node: ts.JsxElement | ts.JsxSelfClosingElement): string =>
      (ts.isJsxElement(node) ? node.openingElement : node).tagName.getText(sourceFile);

    const propOf = (
      node: ts.JsxElement | ts.JsxSelfClosingElement,
      name: string
    ): ts.JsxAttribute | undefined => {
      const attrs = (ts.isJsxElement(node) ? node.openingElement : node).attributes.properties;
      for (const attr of attrs) {
        if (ts.isJsxAttribute(attr) && attr.name.getText(sourceFile) === name) {
          return attr;
        }
      }
      return undefined;
    };

    const stringPropOf = (
      node: ts.JsxElement | ts.JsxSelfClosingElement,
      name: string
    ): string | undefined => {
      const init = propOf(node, name)?.initializer;
      if (init && ts.isStringLiteral(init)) return init.text;
      return undefined;
    };

    const findScrollView = (node: ts.Node): ts.JsxElement | undefined => {
      if (ts.isJsxElement(node) && tagNameOf(node) === 'ScrollView') return node;
      return ts.forEachChild(node, findScrollView);
    };

    const scrollView = findScrollView(sourceFile);
    assert.ok(scrollView, 'ScrollView must exist in PodcastSettingsScreen');

    for (const isImportedMedia of [false, true]) {
      for (const archiveEnabled of [false, true]) {
        const flags: Record<string, boolean> = {
          '!podcast.isImportedMedia': !isImportedMedia,
          archiveEnabled,
          'ps.hasPassword': false,
        };

        const collectVisibleJsx = (
          node: ts.Node
        ): (ts.JsxElement | ts.JsxSelfClosingElement)[] => {
          if (ts.isJsxExpression(node) && node.expression) {
            return collectVisibleJsx(node.expression);
          }
          if (ts.isParenthesizedExpression(node)) {
            return collectVisibleJsx(node.expression);
          }
          if (ts.isConditionalExpression(node)) {
            const cond = node.condition.getText(sourceFile);
            assert.equal(typeof flags[cond], 'boolean', `Unhandled JSX branch condition: ${cond}`);
            return collectVisibleJsx(flags[cond] ? node.whenTrue : node.whenFalse);
          }
          if (ts.isJsxFragment(node)) {
            return node.children.flatMap(collectVisibleJsx);
          }
          if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
            return [node];
          }
          return [];
        };

        const sections: ts.JsxElement[] = Array.from(scrollView.children)
          .flatMap(collectVisibleJsx)
          .filter((el): el is ts.JsxElement => ts.isJsxElement(el) && tagNameOf(el) === 'GroupedSection');

        assert.ok(sections.length >= 3, 'Expected at least 3 sections');
        assert.equal(
          stringPropOf(sections[0], 'title'),
          'Priority',
          'Priority section must be first in ScrollView'
        );

        const priorityRows = Array.from(sections[0].children)
          .flatMap(collectVisibleJsx)
          .filter((el) => tagNameOf(el) === 'SettingsRow');
        assert.deepEqual(
          priorityRows.map((r) => stringPropOf(r, 'title')),
          ['Priority']
        );
        assert.ok(
          propOf(priorityRows[0], 'onPress')?.getText(sourceFile).includes("setPicker('priority')"),
          'Priority row inside first section must open the priority picker'
        );
        assert.ok(Boolean(propOf(priorityRows[0], 'isLast')), 'Lone Priority row must set isLast');

        const sectionTitles = sections.map((s) => stringPropOf(s, 'title') ?? '(untitled)');
        assert.equal(
          sectionTitles.includes('Notifications & Priority'),
          false,
          'Old Notifications & Priority title must be removed'
        );
        assert.equal(
          sectionTitles.includes('Notes & Notifications'),
          !isImportedMedia,
          'Notes & Notifications section must render only for subscribed podcasts'
        );

        for (const section of sections) {
          const rows = Array.from(section.children)
            .flatMap(collectVisibleJsx)
            .filter((el) => tagNameOf(el) === 'SettingsRow');
          if (stringPropOf(section, 'title') === 'Notes & Notifications') {
            assert.deepEqual(
              rows.map((r) => stringPropOf(r, 'title')),
              [
                'Transcribe Episodes',
                ...(archiveEnabled ? ['Include in Archive'] : []),
                'New Episode Alerts',
              ]
            );
          }
          rows.forEach((row, index) => {
            assert.equal(
              Boolean(propOf(row, 'isLast')),
              index === rows.length - 1,
              `Section "${stringPropOf(section, 'title') ?? '(untitled)'}" row ${index} isLast mismatch`
            );
          });
        }
      }
    }
  });
});

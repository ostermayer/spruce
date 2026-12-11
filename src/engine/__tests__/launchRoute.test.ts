import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_OPEN_SCREEN } from '../../models/types';
import {
  isDeepLinkLaunchUrl,
  isInitialLaunchRouteCompleted,
  isInMiddleOfEpisode,
  markInitialLaunchRouteCompleted,
  resetInitialLaunchRouteCompletedForTests,
  resolveInitialLaunchRoutes,
  UNPLAYED_PLAYLIST_ID,
} from '../navigation/launchRoute';

const makeEpisode = (
  id: string,
  overrides: Partial<{ isArchived: boolean; isPlayed: boolean; positionMs: number }> = {}
) => ({
  id,
  isArchived: false,
  isPlayed: false,
  positionMs: 0,
  ...overrides,
});

describe('Cold-launch route resolution: isInMiddleOfEpisode', () => {
  it('returns false when there is no currentEpisodeId or episode is missing/archived', () => {
    const episodes = [
      makeEpisode('ep_1', { positionMs: 120_000 }),
      makeEpisode('ep_arch', { positionMs: 120_000, isArchived: true }),
    ];

    assert.equal(
      isInMiddleOfEpisode({
        playback: { currentEpisodeId: null, isPlaying: false, positionMs: 0 },
        episodes,
      }),
      false
    );
    assert.equal(
      isInMiddleOfEpisode({
        playback: { currentEpisodeId: 'ep_missing', isPlaying: true, positionMs: 60_000 },
        episodes,
      }),
      false
    );
    assert.equal(
      isInMiddleOfEpisode({
        playback: { currentEpisodeId: 'ep_arch', isPlaying: true, positionMs: 60_000 },
        episodes,
      }),
      false
    );
  });

  it('returns true when actively playing a non-archived episode (even at 0ms or marked played)', () => {
    const episodes = [makeEpisode('ep_1', { isPlayed: true, positionMs: 0 })];
    assert.equal(
      isInMiddleOfEpisode({
        playback: { currentEpisodeId: 'ep_1', isPlaying: true, positionMs: 0 },
        episodes,
      }),
      true
    );
  });

  it('returns true when paused mid-episode on an unplayed episode via either playback or episode positionMs', () => {
    assert.equal(
      isInMiddleOfEpisode({
        playback: { currentEpisodeId: 'ep_1', isPlaying: false, positionMs: 45_000 },
        episodes: [makeEpisode('ep_1', { isPlayed: false, positionMs: 0 })],
      }),
      true
    );
    assert.equal(
      isInMiddleOfEpisode({
        playback: { currentEpisodeId: 'ep_1', isPlaying: false, positionMs: 0 },
        episodes: [makeEpisode('ep_1', { isPlayed: false, positionMs: 45_000 })],
      }),
      true
    );
  });

  it('returns false when paused at 0ms or when the paused episode is already played', () => {
    assert.equal(
      isInMiddleOfEpisode({
        playback: { currentEpisodeId: 'ep_1', isPlaying: false, positionMs: 0 },
        episodes: [makeEpisode('ep_1', { isPlayed: false, positionMs: 0 })],
      }),
      false
    );
    assert.equal(
      isInMiddleOfEpisode({
        playback: { currentEpisodeId: 'ep_1', isPlaying: false, positionMs: 300_000 },
        episodes: [makeEpisode('ep_1', { isPlayed: true, positionMs: 300_000 })],
      }),
      false
    );
  });
});

describe('Cold-launch route resolution: resolveInitialLaunchRoutes', () => {
  const playlists = [{ id: UNPLAYED_PLAYLIST_ID }, { id: 'pl_commute' }, { id: 'pl_starred' }];
  const idlePlayback = { currentEpisodeId: null, isPlaying: false, positionMs: 0 };
  const midPlayback = { currentEpisodeId: 'ep_1', isPlaying: false, positionMs: 90_000 };
  const episodes = [makeEpisode('ep_1', { positionMs: 90_000 })];

  it('lands on Podcasts onboarding (full tab bar) when library is empty (fresh install)', () => {
    assert.deepEqual(
      resolveInitialLaunchRoutes({
        defaultOpenScreen: DEFAULT_OPEN_SCREEN,
        playlists,
        playback: idlePlayback,
        episodes: [],
        hasLibraryContent: false,
      }),
      {
        baseTab: '/(tabs)/podcasts',
        playlistId: null,
        openNowPlaying: false,
      }
    );

    assert.deepEqual(
      resolveInitialLaunchRoutes({
        defaultOpenScreen: { type: 'playlist', playlistId: 'pl_commute' },
        playlists,
        playback: midPlayback,
        episodes,
        hasLibraryContent: false,
      }),
      {
        baseTab: '/(tabs)/podcasts',
        playlistId: null,
        openNowPlaying: false,
      }
    );
  });

  it('defaults to Unplayed playlist when defaultOpenScreen is omitted or DEFAULT_OPEN_SCREEN', () => {
    assert.deepEqual(
      resolveInitialLaunchRoutes({
        playlists,
        playback: idlePlayback,
        episodes,
        hasLibraryContent: true,
      }),
      {
        baseTab: '/(tabs)/playlists',
        playlistId: UNPLAYED_PLAYLIST_ID,
        openNowPlaying: false,
      }
    );

    assert.deepEqual(
      resolveInitialLaunchRoutes({
        defaultOpenScreen: DEFAULT_OPEN_SCREEN,
        playlists,
        playback: midPlayback,
        episodes,
      }),
      {
        baseTab: '/(tabs)/playlists',
        playlistId: UNPLAYED_PLAYLIST_ID,
        openNowPlaying: true,
      }
    );
  });

  it('opens Podcasts tab when configured to podcasts, pushing Now Playing only when mid-episode', () => {
    assert.deepEqual(
      resolveInitialLaunchRoutes({
        defaultOpenScreen: { type: 'podcasts' },
        playlists,
        playback: idlePlayback,
        episodes,
      }),
      {
        baseTab: '/(tabs)/podcasts',
        playlistId: null,
        openNowPlaying: false,
      }
    );

    assert.deepEqual(
      resolveInitialLaunchRoutes({
        defaultOpenScreen: { type: 'podcasts' },
        playlists,
        playback: midPlayback,
        episodes,
      }),
      {
        baseTab: '/(tabs)/podcasts',
        playlistId: null,
        openNowPlaying: true,
      }
    );
  });

  it('opens a custom playlist when it exists', () => {
    assert.deepEqual(
      resolveInitialLaunchRoutes({
        defaultOpenScreen: { type: 'playlist', playlistId: 'pl_commute' },
        playlists,
        playback: midPlayback,
        episodes,
      }),
      {
        baseTab: '/(tabs)/playlists',
        playlistId: 'pl_commute',
        openNowPlaying: true,
      }
    );
  });

  it('falls back to Unplayed when a saved playlist was deleted, and to Podcasts if Unplayed is also absent', () => {
    assert.deepEqual(
      resolveInitialLaunchRoutes({
        defaultOpenScreen: { type: 'playlist', playlistId: 'pl_deleted' },
        playlists,
        playback: idlePlayback,
        episodes,
      }),
      {
        baseTab: '/(tabs)/playlists',
        playlistId: UNPLAYED_PLAYLIST_ID,
        openNowPlaying: false,
      }
    );

    assert.deepEqual(
      resolveInitialLaunchRoutes({
        defaultOpenScreen: { type: 'playlist', playlistId: 'pl_deleted' },
        playlists: [{ id: 'pl_other' }],
        playback: midPlayback,
        episodes,
      }),
      {
        baseTab: '/(tabs)/podcasts',
        playlistId: null,
        openNowPlaying: true,
      }
    );

    assert.deepEqual(
      resolveInitialLaunchRoutes({
        defaultOpenScreen: { type: 'playlist', playlistId: UNPLAYED_PLAYLIST_ID },
        playlists: [],
        playback: idlePlayback,
        episodes,
      }),
      {
        baseTab: '/(tabs)/podcasts',
        playlistId: null,
        openNowPlaying: false,
      }
    );
  });
});

describe('Cold-launch route resolution: isDeepLinkLaunchUrl', () => {
  it('rejects empty values, Expo dev-client launcher URLs, and unrecognized schemes', () => {
    assert.equal(isDeepLinkLaunchUrl(null), false);
    assert.equal(isDeepLinkLaunchUrl(undefined), false);
    assert.equal(isDeepLinkLaunchUrl(''), false);
    assert.equal(isDeepLinkLaunchUrl('   '), false);
    assert.equal(isDeepLinkLaunchUrl('exp://192.168.1.10:8081'), false);
    assert.equal(
      isDeepLinkLaunchUrl('exp+spruce://expo-development-client/?url=http%3A%2F%2Flocalhost%3A8081'),
      false
    );
    assert.equal(isDeepLinkLaunchUrl('EXP+spruce-dev://open'), false);
    assert.equal(
      isDeepLinkLaunchUrl('spruce://expo-development-client/?url=http%3A%2F%2Flocalhost%3A8081'),
      false
    );
    assert.equal(isDeepLinkLaunchUrl('spruce://expo-development-client'), false);
    assert.equal(isDeepLinkLaunchUrl('pine://expo-development-client?url=foo'), false);
    assert.equal(isDeepLinkLaunchUrl('https://spruce.fm/episode/123'), false);
    assert.equal(isDeepLinkLaunchUrl('http://example.com/feed.xml'), false);
  });

  it('accepts recognized app schemes (spruce://, pine://) and file/content document imports', () => {
    assert.equal(isDeepLinkLaunchUrl('spruce://play'), true);
    assert.equal(isDeepLinkLaunchUrl('spruce://player'), true);
    assert.equal(isDeepLinkLaunchUrl('SPRUCE://now-playing'), true);
    assert.equal(isDeepLinkLaunchUrl('pine://now-playing'), true);
    assert.equal(isDeepLinkLaunchUrl('file:///var/mobile/Containers/subs.opml'), true);
    assert.equal(isDeepLinkLaunchUrl('content://com.android.providers.downloads/document/42'), true);
  });
});

describe('Cold-launch route resolution: initialLaunchRouteCompleted state', () => {
  it('tracks cold-launch completion and resets cleanly for tests', () => {
    resetInitialLaunchRouteCompletedForTests();
    assert.equal(isInitialLaunchRouteCompleted(), false);
    markInitialLaunchRouteCompleted();
    assert.equal(isInitialLaunchRouteCompleted(), true);
    resetInitialLaunchRouteCompletedForTests();
    assert.equal(isInitialLaunchRouteCompleted(), false);
  });
});

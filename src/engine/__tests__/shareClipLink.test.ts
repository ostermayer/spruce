import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildShareClipMessage,
  buildShareClipUrl,
  canShareClipLink,
  SHARE_CLIP_BASE_URL,
  SHARE_CLIP_MAX_FRAGMENT_LENGTH,
  SHARE_CLIP_SCHEMA_VERSION,
  ShareClipEligibilityInput,
} from '../notes/shareClipLink';
import {
  findEpisodeByGuid,
  findPodcastByFeedUrl,
  parseOpenEpisodeUrl,
} from '../navigation/openEpisodeLink';
import { restoredEpisodeGuid } from '../notes/archiveIdentity';
import { ARCHIVE_PLAYBACK_PODCAST_ID } from '../notes/archivePlayback';

function decodeFragmentJson(url: string): Record<string, unknown> {
  const hashIdx = url.indexOf('#');
  assert.ok(hashIdx > 0, 'share URL must contain a #fragment');
  const fragment = url.slice(hashIdx + 1);
  const b64 = fragment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  return JSON.parse(Buffer.from(padded, 'base64').toString('utf8')) as Record<string, unknown>;
}

function makePublicInput(
  overrides: Partial<ShareClipEligibilityInput> = {}
): ShareClipEligibilityInput {
  return {
    note: {
      episodeKey: 'a'.repeat(64),
      podcastTitle: 'The Craft Podcast',
      episodeTitle: 'Episode 42: Calm Software 🌲',
      artworkUrl: 'https://cdn.example.com/art/show.jpg',
      feedUrl: 'https://feeds.example.com/craft/rss.xml',
      episodeGuid: 'craft-ep-42',
      mediaUrl: 'https://cdn.simplecast.com/audio/f47ac10b-58cc-4372-a567-0e02b2c3d479/ep42.mp3?updated=1700',
      durationSec: 3600,
    },
    clip: {
      startSec: 754,
      endSec: 799,
      quote: 'Good tools stay quiet until you need them.',
    },
    podcast: {
      feedUrl: 'https://feeds.example.com/craft/rss.xml',
      isImportedMedia: false,
      settings: {},
    },
    episode: {
      id: 'ep_42',
      podcastId: 'pod_1',
      guid: 'craft-ep-42',
      mediaUrl: 'https://cdn.simplecast.com/audio/f47ac10b-58cc-4372-a567-0e02b2c3d479/ep42.mp3?updated=1700',
      durationMs: 3_600_000,
    },
    ...overrides,
  };
}

describe('shareClipLink builder and privacy rules', () => {
  it('encodes public podcast clips into a stateless fragment URL and share message', () => {
    const input = makePublicInput();
    assert.equal(canShareClipLink(input), true);
    const url = buildShareClipUrl(input);
    assert.ok(url?.startsWith(`${SHARE_CLIP_BASE_URL}#`));
    assert.ok((url?.split('#')[1].length ?? 0) <= SHARE_CLIP_MAX_FRAGMENT_LENGTH);

    const decoded = decodeFragmentJson(url!);
    assert.deepEqual(decoded, {
      v: SHARE_CLIP_SCHEMA_VERSION,
      a: input.note.mediaUrl,
      s: 754,
      e: 799,
      t: 'Episode 42: Calm Software 🌲',
      p: 'The Craft Podcast',
      f: 'https://feeds.example.com/craft/rss.xml',
      g: 'craft-ep-42',
      i: 'https://cdn.example.com/art/show.jpg',
      d: 3600,
    });

    const msg = buildShareClipMessage(input);
    assert.ok(msg?.includes('The Craft Podcast — Episode 42: Calm Software 🌲 (12:34–13:19)'));
    assert.ok(msg?.endsWith(url!));
  });

  it('hides Share Link for private, authenticated, tokenized, or imported feeds', () => {
    const base = makePublicInput();
    const cases: ShareClipEligibilityInput[] = [
      { ...base, note: { ...base.note, authenticatedFeed: true } },
      { ...base, note: { ...base.note, isPrivateFeed: true } },
      { ...base, podcast: { ...base.podcast!, settings: { username: 'member' } } },
      { ...base, podcast: { ...base.podcast!, settings: { hasPassword: true } } },
      { ...base, podcast: { ...base.podcast!, isImportedMedia: true } },
      {
        ...base,
        note: { ...base.note, feedUrl: 'https://www.patreon.com/rss/secret' },
        podcast: { ...base.podcast!, feedUrl: 'https://www.patreon.com/rss/secret' },
      },
      {
        ...base,
        note: { ...base.note, feedUrl: 'https://feeds.example.com/rss?token=secret123' },
        podcast: { ...base.podcast!, feedUrl: 'https://feeds.example.com/rss?token=secret123' },
      },
      {
        ...base,
        note: {
          ...base.note,
          feedUrl: 'https://feeds.example.com/f47ac10b-58cc-4372-a567-0e02b2c3d479/rss.xml',
        },
        podcast: undefined,
      },
      {
        ...base,
        note: { ...base.note, mediaUrl: 'https://s3.example.com/archive/ep.mp3?X-Amz-Signature=abc' },
      },
      {
        ...base,
        note: { ...base.note, mediaUrl: 'https://spruceapp.fm/api/notes/archive/file.mp3' },
      },
      {
        ...base,
        note: { ...base.note, mediaUrl: 'http://cdn.example.com/insecure.mp3' },
      },
      {
        ...base,
        note: { ...base.note, mediaUrl: 'file:///var/mobile/imported.mp3' },
      },
    ];
    for (const c of cases) {
      assert.equal(canShareClipLink(c), false);
      assert.equal(buildShareClipUrl(c), null);
    }
  });

  it('hides Share Link for Archive copies whose feed no longer lists them, but allows live public library episodes', () => {
    const base = makePublicInput();
    assert.equal(canShareClipLink({ ...base, isArchivedCopy: true }), true);

    assert.equal(
      canShareClipLink({
        ...base,
        episode: undefined,
        isArchivedCopy: true,
      }),
      false
    );
    assert.equal(
      canShareClipLink({
        ...base,
        note: { ...base.note, episodeGuid: restoredEpisodeGuid('b'.repeat(64)) },
      }),
      false
    );
    assert.equal(
      canShareClipLink({
        ...base,
        episode: { ...base.episode!, guid: restoredEpisodeGuid('b'.repeat(64)) },
      }),
      false
    );
    assert.equal(
      canShareClipLink({
        ...base,
        episode: { ...base.episode!, podcastId: ARCHIVE_PLAYBACK_PODCAST_ID },
      }),
      false
    );
  });

  it('omits unsafe artwork and trims metadata to respect the 2048-char fragment cap', () => {
    const base = makePublicInput();
    const withHttpArt = buildShareClipUrl({
      ...base,
      note: { ...base.note, artworkUrl: 'http://cdn.example.com/art.jpg' },
    });
    assert.ok(withHttpArt);
    assert.equal(decodeFragmentJson(withHttpArt!).i, undefined);

    const longFeedUrl = `https://feeds.example.com/${'show-'.repeat(75)}rss.xml`;
    const longInput = makePublicInput({
      podcast: { feedUrl: longFeedUrl, isImportedMedia: false, settings: {} },
      note: {
        ...makePublicInput().note,
        artworkUrl: `https://cdn.example.com/${'art-'.repeat(100)}cover.jpg`,
        mediaUrl: `https://cdn.example.com/${'episode-'.repeat(70)}audio.mp3`,
        feedUrl: longFeedUrl,
        episodeTitle: 'Long Episode '.repeat(25),
        podcastTitle: 'Long Show '.repeat(25),
      },
    });
    const url = buildShareClipUrl(longInput);
    assert.ok(url);
    assert.ok(url!.split('#')[1].length <= SHARE_CLIP_MAX_FRAGMENT_LENGTH);
    assert.equal(decodeFragmentJson(url!).i, undefined);
  });

  it('rejects invalid clip windows', () => {
    const base = makePublicInput();
    assert.equal(canShareClipLink({ ...base, clip: { startSec: 200, endSec: 150 } }), false);
    assert.equal(canShareClipLink({ ...base, clip: { startSec: 5000, endSec: 5030 } }), false);
  });

  it('sets z: 1 only when resolveEffectiveValueBlock has at least one valid recipient, within 2048-char cap', () => {
    const base = makePublicInput();
    const withoutValue = buildShareClipUrl(base);
    assert.ok(withoutValue);
    assert.equal(decodeFragmentJson(withoutValue!).z, undefined);

    const withPodcastValue = buildShareClipUrl({
      ...base,
      podcast: {
        ...base.podcast!,
        valueBlock: {
          type: 'lightning',
          method: 'keysend',
          recipients: [{ name: 'Host', type: 'lnaddress', address: 'host@example.com', split: 100 }],
        },
      },
    });
    assert.ok(withPodcastValue);
    const decodedPodcast = decodeFragmentJson(withPodcastValue!);
    assert.equal(decodedPodcast.z, 1);
    assert.equal('recipients' in decodedPodcast, false, 'link must never carry recipients');

    const withEpisodeValue = buildShareClipUrl({
      ...base,
      episode: {
        ...base.episode!,
        valueBlock: {
          type: 'lightning',
          method: 'keysend',
          recipients: [{ name: 'Node', type: 'node', address: `02${'a'.repeat(64)}`, split: 100 }],
        },
      },
    });
    assert.ok(withEpisodeValue);
    assert.equal(decodeFragmentJson(withEpisodeValue!).z, 1);

    const withInvalidRecipientsOnly = buildShareClipUrl({
      ...base,
      podcast: {
        ...base.podcast!,
        valueBlock: {
          type: 'lightning',
          method: 'keysend',
          recipients: [
            { name: 'Bad', type: 'lnaddress', address: 'bad@localhost', split: 100 },
            { name: 'Zero', type: 'lnaddress', address: 'ok@example.com', split: 0 },
          ],
        },
      },
    });
    assert.ok(withInvalidRecipientsOnly);
    assert.equal(decodeFragmentJson(withInvalidRecipientsOnly!).z, undefined);
  });
});

describe('openEpisodeLink URL parsing and library matching', () => {
  it('parses valid spruce:// and pine:// open-episode deep links including zap=1', () => {
    const res = parseOpenEpisodeUrl(
      'spruce://open-episode?feed=https%3A%2F%2Ffeeds.example.com%2Frss.xml&guid=ep-42&t=754.9'
    );
    assert.deepEqual(res, {
      feedUrl: 'https://feeds.example.com/rss.xml',
      guid: 'ep-42',
      startSec: 754,
      openZap: false,
    });

    const withZap = parseOpenEpisodeUrl(
      'spruce://open-episode?feed=https%3A%2F%2Ffeeds.example.com%2Frss.xml&guid=ep-42&t=754&zap=1'
    );
    assert.deepEqual(withZap, {
      feedUrl: 'https://feeds.example.com/rss.xml',
      guid: 'ep-42',
      startSec: 754,
      openZap: true,
    });

    const legacy = parseOpenEpisodeUrl(
      'pine://open-episode?feed=https%3A%2F%2Ffeeds.example.com%2Frss.xml&guid=ep-42&zap=0'
    );
    assert.deepEqual(legacy, {
      feedUrl: 'https://feeds.example.com/rss.xml',
      guid: 'ep-42',
      startSec: 0,
      openZap: false,
    });
  });

  it('rejects malformed, credentialed, or out-of-range open-episode URLs', () => {
    const bad = [
      'https://spruceapp.fm/open-episode?feed=https://a.com/rss&guid=1',
      'spruce://subscribe?feed=https://a.com/rss&guid=1',
      'spruce://open-episode?feed=javascript:alert(1)&guid=1',
      'spruce://open-episode?feed=https://user:pass@a.com/rss&guid=1',
      'spruce://open-episode?feed=https://a.com/rss',
      'spruce://open-episode?feed=https://a.com/rss&guid=1&t=-5',
      'spruce://open-episode?feed=https://a.com/rss&guid=1&t=abc',
      'spruce://open-episode?feed=https://a.com/rss&guid=1&t=999999',
    ];
    for (const url of bad) {
      assert.equal(parseOpenEpisodeUrl(url), null, `should reject ${url}`);
    }
  });

  it('matches subscribed podcasts and episodes cleanly', () => {
    const podcasts = [
      { id: 'p1', feedUrl: 'https://feeds.example.com/show/' },
      { id: 'p2', feedUrl: 'https://feeds.example.com/other.xml' },
    ];
    assert.equal(
      findPodcastByFeedUrl(podcasts, 'http://FEEDS.EXAMPLE.COM/show')?.id,
      'p1'
    );
    assert.equal(
      findPodcastByFeedUrl(podcasts, 'https://feeds.example.com/show?token=secret'),
      undefined
    );

    const episodes = [
      { id: 'e1', podcastId: 'p1', guid: 'guid-1' },
      { id: 'e2', podcastId: 'p2', guid: 'guid-1' },
    ];
    assert.equal(findEpisodeByGuid(episodes, 'p1', 'guid-1')?.id, 'e1');
    assert.equal(findEpisodeByGuid(episodes, 'p1', 'e1')?.id, 'e1');
    assert.equal(findEpisodeByGuid(episodes, 'p1', 'missing'), undefined);
  });
});

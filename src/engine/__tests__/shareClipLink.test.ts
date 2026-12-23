import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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
  resolveLinkStartMs,
  runLinkedEpisodePlay,
} from '../navigation/openEpisodeLink';
import { restoredEpisodeGuid } from '../notes/archiveIdentity';
import { isPublicHostname } from '../utils/publicHost';
import { SHARED_PUBLIC_HOST_CASES } from './fixtures/publicHostCases';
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
        episode: { ...base.episode!, mediaUrl: 'http://cdn.example.com/insecure.mp3' },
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

  it('refuses eligibility and the final link when only My Notes remembers a login', () => {
    const base = makePublicInput();
    const input = { ...base, personal: { episodeKey: base.note.episodeKey, isPrivateFeed: true } };
    assert.equal(canShareClipLink({ ...base, personalNotesLoadFailed: true }), false);
    assert.equal(buildShareClipMessage({ ...base, personalNotesLoadFailed: true }), null);
    assert.equal(canShareClipLink(input), false);
    assert.equal(buildShareClipUrl(input), null);
    assert.equal(buildShareClipMessage(input), null);
  });

  it('refuses a restored GUID with surrounding whitespace before writing a clip link', () => {
    const base = makePublicInput();
    const note = { ...base.note, episodeGuid: ' ' + restoredEpisodeGuid('b'.repeat(64)) + ' ' };
    assert.equal(buildShareClipUrl({ ...base, note }), null);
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
      episode: { ...makePublicInput().episode!, mediaUrl: `https://cdn.example.com/${'episode-'.repeat(70)}audio.mp3` },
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
  it('parses valid spruce:// and pine:// open-episode deep links', () => {
    const res = parseOpenEpisodeUrl(
      'spruce://open-episode?feed=https%3A%2F%2Ffeeds.example.com%2Frss.xml&guid=ep-42&t=754.9'
    );
    assert.deepEqual(res, {
      feedUrl: 'https://feeds.example.com/rss.xml',
      guid: 'ep-42',
      startSec: 754,
    });

    const legacy = parseOpenEpisodeUrl(
      'pine://open-episode?feed=https%3A%2F%2Ffeeds.example.com%2Frss.xml&guid=ep-42&zap=0'
    );
    assert.deepEqual(legacy, {
      feedUrl: 'https://feeds.example.com/rss.xml',
      guid: 'ep-42',
      startSec: 0,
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
      findPodcastByFeedUrl(podcasts, 'https://FEEDS.EXAMPLE.COM/show/')?.id,
      'p1'
    );
    assert.equal(findPodcastByFeedUrl(podcasts, 'http://feeds.example.com/show/'), undefined);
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

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LN_VALUE_BLOCK = {
  type: 'lightning' as const,
  method: 'keysend' as const,
  recipients: [{ name: 'Host', type: 'lnaddress' as const, address: 'host@example.com', split: 100 }],
};

describe('shareClipLink review fixes', () => {
  it('truncates a long title on a whole character, never inside an emoji', () => {
    const base = makePublicInput();
    const title = `${'a'.repeat(238)}🌲Z and more words after the cut`;
    const url = buildShareClipUrl({ ...base, note: { ...base.note, episodeTitle: title } });
    const t = String(decodeFragmentJson(url!).t);
    assert.equal(LONE_SURROGATE_RE.test(t), false);
    assert.ok(t.endsWith('…'));
  });

  it('keeps whole characters when the fragment cap forces the shorter titles', () => {
    const base = makePublicInput();
    const audio = `https://cdn.example.com/audio/${'x'.repeat(600)}.mp3`;
    const input: ShareClipEligibilityInput = {
      ...base,
      note: {
        ...base.note,
        episodeTitle: `${'a'.repeat(78)}🌲${'界'.repeat(150)}`,
        podcastTitle: '界'.repeat(170),
        mediaUrl: audio,
      },
      episode: { ...base.episode!, mediaUrl: audio },
    };
    const decoded = decodeFragmentJson(buildShareClipUrl(input)!);
    assert.equal(decoded.i, undefined, 'artwork goes first');
    assert.ok(String(decoded.t).length <= 80);
    assert.equal(LONE_SURROGATE_RE.test(String(decoded.t)), false);
    assert.equal(LONE_SURROGATE_RE.test(String(decoded.p)), false);
  });

  it('takes feed and zap hint only from the note\'s own subscription', () => {
    const base = makePublicInput();
    const otherShow = buildShareClipUrl({
      ...base,
      podcast: {
        feedUrl: 'https://feeds.other.example/syndicated.xml',
        isImportedMedia: false,
        settings: {},
        valueBlock: LN_VALUE_BLOCK,
      },
      episode: { ...base.episode!, podcastId: 'pod_other', guid: '1', valueBlock: LN_VALUE_BLOCK },
    });
    const decoded = decodeFragmentJson(otherShow!);
    assert.equal(decoded.f, base.note.feedUrl);
    assert.equal(decoded.g, base.note.episodeGuid);
    assert.equal(decoded.z, undefined);
  });

  it('gives no zap hint for an episode whose feed has no guid', () => {
    const base = makePublicInput();
    const madeUpGuid = 'guid_0abc12d0xyz789';
    const url = buildShareClipUrl({
      ...base,
      note: { ...base.note, episodeGuid: madeUpGuid },
      podcast: { ...base.podcast!, valueBlock: LN_VALUE_BLOCK },
      episode: { ...base.episode!, guid: madeUpGuid },
    });
    assert.ok(url, 'the clip itself still shares');
    assert.equal(decodeFragmentJson(url!).z, undefined);
  });

  it('refuses trailing-dot, local, encoded-private and token media or feed addresses', () => {
    const base = makePublicInput();
    const badMedia = [
      'https://patreon.com./audio/ep.mp3',
      'https://localhost./ep.mp3',
      'https://192.168.1.10./ep.mp3',
      'https://cdn.example.com/p%72ivate/ep.mp3',
      'https://spruceapp.fm/api/notes%2Farchive/ep.mp3',
      'https://cdn.example.com/ep.mp3?jwt=eyJhbGciOi',
    ];
    for (const mediaUrl of badMedia) {
      const input = { ...base, note: { ...base.note, mediaUrl }, episode: { ...base.episode!, mediaUrl } };
      assert.equal(canShareClipLink(input), false, mediaUrl);
    }
    for (const feedUrl of ['https://intranet./feed.xml', 'https://nas.local./feed.xml']) {
      const input = { ...base, note: { ...base.note, feedUrl }, podcast: { ...base.podcast!, feedUrl } };
      assert.equal(canShareClipLink(input), false, feedUrl);
    }
  });
});

describe('shareClipLink round 2 fixes', () => {
  it('refuses a media path that does not decode, as no one knows what a server reads there', () => {
    const base = makePublicInput();
    for (const mediaUrl of [
      'https://cdn.example.com/p%72ivate/100%_ep.mp3',
      'https://spruceapp.fm/api/notes%2Farchive/100%_ep.mp3',
    ]) {
      const input = { ...base, note: { ...base.note, mediaUrl }, episode: { ...base.episode!, mediaUrl } };
      assert.equal(canShareClipLink(input), false, mediaUrl);
    }
  });

  it('refuses a GUID that carries a token, such as an item link taken as the GUID', () => {
    const base = makePublicInput();
    for (const guid of [
      'https://show.example.com/episodes/42?token=sample',
      'https://show.example.com/episodes/42?%74oken=sample',
      'https://member:pw@show.example.com/episodes/42',
      'ep-42?X-Amz-Signature=abc',
    ]) {
      const input = { ...base, note: { ...base.note, episodeGuid: guid }, episode: { ...base.episode!, guid } };
      assert.equal(buildShareClipUrl(input), null, guid);
    }
    const plainLink = 'https://show.example.com/episodes/42?utm_source=rss';
    const ok = buildShareClipUrl({
      ...base,
      note: { ...base.note, episodeGuid: plainLink },
      episode: { ...base.episode!, guid: plainLink },
    });
    assert.equal(decodeFragmentJson(ok!).g, plainLink);
  });

  it('uses the refreshed library episode\'s audio and titles, and refuses audio it made private', () => {
    const base = makePublicInput();
    const fresh: ShareClipEligibilityInput = {
      ...base,
      note: { ...base.note, episodeTitle: 'Ep 42: Calm Sofware (typo)', podcastTitle: 'Craft (old)' },
      podcast: { ...base.podcast!, title: 'The Craft Podcast' },
      episode: { ...base.episode!, title: 'Episode 42: Calm Software', mediaUrl: 'https://cdn.example.com/audio/ep42-v2.mp3' },
    };
    const decoded = decodeFragmentJson(buildShareClipUrl(fresh)!);
    assert.equal(decoded.a, 'https://cdn.example.com/audio/ep42-v2.mp3');
    assert.equal(decoded.t, 'Episode 42: Calm Software');
    assert.equal(decoded.p, 'The Craft Podcast');
    assert.match(buildShareClipMessage(fresh)!, /^The Craft Podcast — Episode 42: Calm Software \(12:34–13:19\)/);

    for (const mediaUrl of ['https://cdn.example.com/private/ep42.mp3', 'https://cdn.example.com/ep42.mp3?X-Amz-Signature=abc']) {
      const restricted = { ...fresh, episode: { ...fresh.episode!, mediaUrl } };
      assert.equal(canShareClipLink(restricted), false, mediaUrl);
    }
  });

  it('builds the message from the same own-library context as the link', () => {
    const base = makePublicInput();
    const otherShow: ShareClipEligibilityInput = {
      ...base,
      note: { ...base.note, durationSec: 0 },
      podcast: { feedUrl: 'https://feeds.other.example/syndicated.xml', isImportedMedia: false, settings: {} },
      episode: { ...base.episode!, podcastId: 'pod_other', guid: '1', durationMs: 700_000 },
    };
    const url = buildShareClipUrl(otherShow);
    assert.ok(url);
    const message = buildShareClipMessage(otherShow);
    assert.ok(message?.includes('(12:34–13:19)'), String(message));
    assert.ok(message?.endsWith(url!));
  });
});

describe('one public-hostname rule with the server and the clip page', () => {
  it('decides every shared hostname case as the server does', () => {
    for (const [host, expected] of SHARED_PUBLIC_HOST_CASES) {
      assert.equal(isPublicHostname(host), expected, host);
    }
  });

  it('shares a clip from a Punycode feed and refuses malformed or trailing-dot hosts', () => {
    const base = makePublicInput();
    const withFeed = (feedUrl: string) => ({
      ...base,
      note: { ...base.note, feedUrl },
      podcast: { ...base.podcast!, feedUrl },
    });
    assert.equal(canShareClipLink(withFeed('https://xn--e1afmkfd.xn--p1ai/feed.xml')), true);
    assert.equal(canShareClipLink(withFeed('https://пример.рф/feed.xml')), true);
    for (const feedUrl of [
      'https://my_host.example.com/feed.xml',
      'https://feeds.example.com./feed.xml',
      'https://app.localhost/feed.xml',
      'https://nas.home.arpa/feed.xml',
    ]) {
      assert.equal(canShareClipLink(withFeed(feedUrl)), false, feedUrl);
    }
  });
});

describe('open-episode links: review fixes', () => {
  it('accepts only public https feeds', () => {
    const bad = [
      'spruce://open-episode?feed=http%3A%2F%2Ffeeds.example.com%2Frss.xml&guid=1',
      'spruce://open-episode?feed=https%3A%2F%2F192.168.1.5%2Ffeed.xml&guid=1',
      'spruce://open-episode?feed=https%3A%2F%2Flocalhost%2Ffeed.xml&guid=1',
      'spruce://open-episode?feed=https%3A%2F%2Fnas.local.%2Ffeed.xml&guid=1',
    ];
    for (const url of bad) assert.equal(parseOpenEpisodeUrl(url), null, url);
  });

  it('prefers the subscription at the exact feed address', () => {
    const podcasts = [
      { id: 'slash', feedUrl: 'https://feeds.example.com/show/' },
      { id: 'exact', feedUrl: 'https://feeds.example.com/show' },
    ];
    assert.equal(findPodcastByFeedUrl(podcasts, 'https://feeds.example.com/show')?.id, 'exact');
    assert.equal(findPodcastByFeedUrl(podcasts, 'https://feeds.example.com/show/')?.id, 'slash');
  });

  it('ignores a shared time at or past the episode end', () => {
    assert.equal(resolveLinkStartMs(754, 3_600_000), 754_000);
    assert.equal(resolveLinkStartMs(86_399, 2_400_000), undefined);
    assert.equal(resolveLinkStartMs(2_400, 2_400_000), undefined);
    assert.equal(resolveLinkStartMs(754, 0), 754_000, 'an unknown length keeps the time');
  });
});

/** Source text without its comments, so a rule about code is not tripped by prose. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
}

describe('open-episode links open the episode only', () => {
  it('reads a zap=1 link as the same episode link, with nothing that asks for the Zap sheet', () => {
    const base = 'spruce://open-episode?feed=https%3A%2F%2Ffeeds.example.com%2Frss.xml&guid=ep-42&t=754';
    assert.deepEqual(parseOpenEpisodeUrl(`${base}&zap=1`), parseOpenEpisodeUrl(base));
    assert.deepEqual(parseOpenEpisodeUrl(`${base}&zap=1`), {
      feedUrl: 'https://feeds.example.com/rss.xml',
      guid: 'ep-42',
      startSec: 754,
    });
  });

  it('opens the player without a Zap request, and the player never opens the Zap sheet from a route', () => {
    const root = path.resolve(__dirname, '../../..');
    const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
    assert.equal(fs.existsSync(path.join(root, 'src/engine/navigation/openZapRequest.ts')), false);
    const flow = read('src/engine/navigation/openEpisodeFlow.ts');
    assert.doesNotMatch(withoutComments(flow), /zap/i);
    // The order (intent check, play, release, open only once played) is tested on its own.
    const play = bodyOf(flow, 'async function playLinkedEpisode(');
    assert.match(play, /runLinkedEpisodePlay\(/);
    assert.match(play, /tapIsCurrent: \(\) => isPlayIntentCurrent\(tap\.intent\)/);
    assert.match(play, /openPlayer: \(\) => router\.navigate\('\/player'\)/, 'the link opens the player with no params');

    const player = read('src/app/player.tsx');
    assert.doesNotMatch(player, /useLocalSearchParams<\{[^}]*zap/);
    assert.doesNotMatch(player, /zapReq|OpenZapRequest|zapSheetKey/);
    assert.match(player, /if \(!effectiveValueBlock && zapModalVisible\) setZapModalVisible\(false\)/);
  });

  it('asks only to subscribe and play, with no Zap in the question', () => {
    const root = path.resolve(__dirname, '../../..');
    const flow = fs.readFileSync(path.join(root, 'src/engine/navigation/openEpisodeFlow.ts'), 'utf8');
    const confirm = withoutComments(flow.slice(flow.indexOf('function confirmSubscribeAndPlay(')));
    assert.match(confirm, /Subscribe & Play/);
    assert.doesNotMatch(confirm, /zap/i);
  });
});

/** The body of the function or method that starts at `signature`, braces matched. */
function bodyOf(source: string, signature: string): string {
  const at = source.indexOf(signature);
  assert.ok(at !== -1, `${signature} must exist`);
  const open = source.indexOf('{', at + signature.length - 1);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}') depth -= 1;
    if (depth === 0) return source.slice(at, i + 1);
  }
  throw new Error(`${signature} has no end`);
}

function deferredValue<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('open-episode links round 2', () => {
  it('opens only the subscription at the exact feed address, or asks to subscribe', () => {
    const podcasts = [{ id: 'cleartext', feedUrl: 'http://feeds.example.com/show/' }];
    assert.equal(findPodcastByFeedUrl(podcasts, 'https://feeds.example.com/show'), undefined);
    assert.equal(findPodcastByFeedUrl(podcasts, 'https://feeds.example.com/show/'), undefined);
    const exact = [{ id: 'exact', feedUrl: 'https://feeds.example.com/show/' }];
    assert.equal(findPodcastByFeedUrl(exact, 'https://FEEDS.example.com/show/')?.id, 'exact');
    assert.equal(findPodcastByFeedUrl(exact, 'https://feeds.example.com/show'), undefined);
  });

  function linkHarness(options: { episode?: { id: string; durationMs: number }; liveDurationMs?: number } = {}) {
    const calls = { played: [] as (number | undefined)[], released: 0, notFound: 0, opened: 0, refreshed: 0 };
    const state = { tapCurrent: true, episode: options.episode as { id: string; durationMs: number } | undefined };
    const refresh = deferredValue<void>();
    const play = deferredValue<boolean>();
    const deps = {
      findEpisode: () => state.episode,
      refreshFeed: () => {
        calls.refreshed += 1;
        return refresh.promise;
      },
      tapIsCurrent: () => state.tapCurrent,
      liveDurationMs: () => options.liveDurationMs ?? 0,
      play: (_id: string, startMs: number | undefined) => {
        calls.played.push(startMs);
        return play.promise;
      },
      releaseTap: () => {
        calls.released += 1;
      },
      alertNotFound: () => {
        calls.notFound += 1;
      },
      openPlayer: () => {
        calls.opened += 1;
      },
    };
    return { calls, state, refresh, play, deps };
  }

  it('drops a link the listener replaced while the feed refreshed', async () => {
    const h = linkHarness();
    const run = runLinkedEpisodePlay({ startSec: 754 }, true, h.deps);
    h.state.tapCurrent = false;
    h.state.episode = { id: 'ep', durationMs: 3_600_000 };
    h.refresh.resolve();
    h.play.resolve(true);
    await run;
    assert.equal(h.calls.refreshed, 1);
    assert.deepEqual(h.calls.played, []);
    assert.equal(h.calls.notFound, 0);
  });

  it('says the episode is gone only while the link still counts', async () => {
    const h = linkHarness();
    const run = runLinkedEpisodePlay({ startSec: 0 }, true, h.deps);
    h.refresh.resolve();
    await run;
    assert.equal(h.calls.notFound, 1);
  });

  it('opens the player only once the play started and was not dropped', async () => {
    const dropped = linkHarness({ episode: { id: 'ep', durationMs: 3_600_000 } });
    const run = runLinkedEpisodePlay({ startSec: 754 }, false, dropped.deps);
    await Promise.resolve();
    assert.equal(dropped.calls.released, 1, 'the tap lets go once its play started');
    dropped.play.resolve(false);
    await run;
    assert.equal(dropped.calls.opened, 0);
    assert.deepEqual(dropped.calls.played, [754_000]);

    const played = linkHarness({ episode: { id: 'ep', durationMs: 3_600_000 } });
    const ok = runLinkedEpisodePlay({ startSec: 754 }, false, played.deps);
    played.play.resolve(true);
    await ok;
    assert.equal(played.calls.opened, 1);
  });

  it('judges the shared time by the player\'s duration when the feed gives none', async () => {
    const h = linkHarness({ episode: { id: 'ep', durationMs: 0 }, liveDurationMs: 1_800_000 });
    const run = runLinkedEpisodePlay({ startSec: 86_399 }, false, h.deps);
    h.play.resolve(true);
    await run;
    assert.deepEqual(h.calls.played, [undefined], 'a time past the end never finishes the episode');
  });

  it('passes a time past the feed\'s duration on: the player judges it by the length it measures (final check F9)', async () => {
    // The feed says 30 min; this listener's stream lasts 32 min; the link is at 30:40.
    const notLoaded = linkHarness({ episode: { id: 'ep', durationMs: 1_800_000 } });
    const run = runLinkedEpisodePlay({ startSec: 1_840 }, false, notLoaded.deps);
    notLoaded.play.resolve(true);
    await run;
    assert.deepEqual(notLoaded.calls.played, [1_840_000], 'the load start check decides');

    const measuredLonger = linkHarness({ episode: { id: 'ep', durationMs: 1_800_000 }, liveDurationMs: 1_920_000 });
    const longer = runLinkedEpisodePlay({ startSec: 1_840 }, false, measuredLonger.deps);
    measuredLonger.play.resolve(true);
    await longer;
    assert.deepEqual(measuredLonger.calls.played, [1_840_000]);

    const measuredShorter = linkHarness({ episode: { id: 'ep', durationMs: 3_600_000 }, liveDurationMs: 1_800_000 });
    const shorter = runLinkedEpisodePlay({ startSec: 1_840 }, false, measuredShorter.deps);
    measuredShorter.play.resolve(true);
    await shorter;
    assert.deepEqual(measuredShorter.calls.played, [undefined], 'past the measured end: plays from its place');
  });

  const root = path.resolve(__dirname, '../../..');
  const notesSrc = fs.readFileSync(path.join(root, 'src/engine/notes/notesService.ts'), 'utf8');
  const storeSrc = fs.readFileSync(path.join(root, 'src/store/usePineStore.ts'), 'utf8');

  it('keeps the queue for a queued episode and plays the current one on in place', () => {
    const play = bodyOf(notesSrc, 'async function playNoteEpisode(');
    assert.match(play, /const sameQueue = keptQueueFor\(live, episodeId\);/);
    assert.match(play, /\.\.\.sameQueue,/);
    const inPlace = play.indexOf('const tap = currentEpisodeTap({');
    assert.ok(inPlace !== -1 && inPlace < play.indexOf('store.playEpisode('));
    assert.match(play, /if \(tap === 'resume'\) return resumeCurrentNoteEpisode\(\);/);
  });

  it('starts a note\'s or link\'s time exactly there, with no Resume-Back', () => {
    const seek = bodyOf(notesSrc, 'async function seekCurrentNoteEpisode(');
    assert.match(seek, /if \(!usePineStore\.getState\(\)\.playback\.isPlaying\) await store\.resumeAtPosition\(\);/);
    assert.doesNotMatch(seek, /togglePlayPause/);
    const resume = bodyOf(storeSrc, 'resumeAtPosition: async () =>');
    const cleared = resume.indexOf('pausedAtMs = null;');
    assert.ok(cleared !== -1 && cleared < resume.indexOf('await get().togglePlayPause();'));
  });

  it('switches the media variant only of the episode a Watch Video tap was made on', () => {
    const wrapper = bodyOf(storeSrc, 'store.switchCurrentEpisodeMediaVariant = (expectedEpisodeId) =>');
    assert.match(wrapper, /expectedEpisodeId !== undefined && episodeId !== expectedEpisodeId/);
    const action = bodyOf(storeSrc, 'switchCurrentEpisodeMediaVariant: async (expectedEpisodeId) =>');
    assert.match(action, /if \(!epId \|\| \(expectedEpisodeId !== undefined && epId !== expectedEpisodeId\)\) return null;/);
    assert.match(action, /if \(nextUsingAlternate && !hasNativeAlternateMedia\(episode\)\) return null;/);
    const player = fs.readFileSync(path.join(root, 'src/app/player.tsx'), 'utf8');
    assert.match(player, /onSwitchRssVideo: switchMediaVariant,/);
    assert.match(player, /const handleSwitchMediaVariant = useCallback\(\(\) => switchMediaVariant\(\), \[switchMediaVariant\]\);/);
  });

  it('checks a start chosen without a known duration once the real one loads', () => {
    const play = bodyOf(storeSrc, 'playEpisode: async (episodeId, options) =>');
    assert.match(
      play,
      /startCheckFor\(\{\s*start: startPosition,\s*explicitStartMs: options\?\.startPositionMs,\s*episode,?\s*\}\)/
    );
    // The player checks it before its start seek (audioControllerBattery tests); the store protects
    // the start the player chose instead.
    assert.match(play, /startPositionMs: startPos,\s*startCheck,/);
    assert.match(storeSrc, /loadedGen = rawStatus\.generation;\s*takeStartCorrection\(rawStatus\.generation\);/);
  });
});

it('a shared link still asks to add a hidden show', () => {
  const p = { id: 'h', feedUrl: 'https://example.org/podcast', notSubscribed: true };
  assert.equal(findPodcastByFeedUrl([p], p.feedUrl), undefined);
});

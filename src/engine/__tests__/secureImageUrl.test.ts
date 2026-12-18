import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parsePodcastFeedXml, parsePodcasting20JsonChapters } from '../parser/feedParser';
import { chapterPictureUrl } from '../parser/chapterSource';
import { resolveChapterArtwork } from '../playback/chapterNavigation';
import { resolveEpisodeArtwork, resolvePodcastArtwork, secureImageUrl } from '../utils/artwork';

/** A Relay FM-style feed: every address in plain http, as Upgrade's feed gives them. */
const RELAY_STYLE_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"
  xmlns:psc="http://podlove.org/simple-chapters" xmlns:podcast="https://podcastindex.org/namespace/1.0">
  <channel>
    <title>Upgrade</title>
    <link>http://www.relay.fm/upgrade</link>
    <itunes:image href="http://files.relay.fm/u/upgrade_artwork.png"/>
    <item>
      <title>650: The Function of the Bumping</title>
      <guid>http://relay.fm/upgrade/650</guid>
      <link>http://www.relay.fm/upgrade/650</link>
      <itunes:image href="http://files.relay.fm/u/upgrade_650.png"/>
      <enclosure url="http://traffic.example.com/upgrade_650.mp3" length="1" type="audio/mpeg"/>
      <podcast:chapters url="http://www.relay.fm/upgrade/650/chapters.json" type="application/json+chapters"/>
      <podcast:transcript url="http://www.relay.fm/upgrade/650/transcript.vtt" type="text/vtt"/>
      <podcast:contentLink href="http://www.relay.fm/upgrade/650/video">Video</podcast:contentLink>
      <psc:chapters version="1.2">
        <psc:chapter start="00:00:00" title="Intro"/>
        <psc:chapter start="00:00:28" title="Snell Talk" image="http://files.relay.fm/u/snell.png" href="http://www.relay.fm/snell"/>
      </psc:chapters>
    </item>
    <item>
      <title>649</title>
      <guid>http://relay.fm/upgrade/649</guid>
      <itunes:image href="/u/upgrade_649.png"/>
      <enclosure url="http://traffic.example.com/upgrade_649.mp3" length="1" type="audio/mpeg"/>
    </item>
  </channel>
</rss>`;

describe('Artwork over https (B3: Relay FM shows showed no artwork)', () => {
  it('upgrades only a plain http address', () => {
    assert.equal(secureImageUrl('http://files.relay.fm/u/art.png'), 'https://files.relay.fm/u/art.png');
    assert.equal(secureImageUrl('HTTP://files.relay.fm/u/art.png'), 'https://files.relay.fm/u/art.png');
    assert.equal(secureImageUrl('  http://cdn.example.com/a.png  '), 'https://cdn.example.com/a.png');
    assert.equal(
      secureImageUrl('http://cdn.example.com/a.png?from=http://b.example.com#top'),
      'https://cdn.example.com/a.png?from=http://b.example.com#top'
    );
    for (const kept of [
      'https://cdn.example.com/a.png',
      '//cdn.example.com/a.png',
      '/u/a.png',
      'cover.jpg',
      'file:///var/mobile/a.png',
      'chapter-image:0f.jpg',
      'data:image/png;base64,AAAA',
      'httpx://cdn.example.com/a.png',
      'http:/cdn.example.com/a.png',
      '',
    ]) {
      assert.equal(secureImageUrl(kept), kept, kept);
    }
    assert.equal(secureImageUrl(undefined), undefined);
  });

  it("a feed's pictures come over https; its audio, links, chapters file and transcript do not", () => {
    const { podcast, episodes } = parsePodcastFeedXml(RELAY_STYLE_FEED, 'http://www.relay.fm/upgrade/feed');
    const [latest, older] = episodes;
    assert.equal(podcast.artworkUrl, 'https://files.relay.fm/u/upgrade_artwork.png');
    assert.equal(latest.artworkUrl, 'https://files.relay.fm/u/upgrade_650.png');
    // A relative picture resolves against the http feed first, then goes over https.
    assert.equal(older.artworkUrl, 'https://www.relay.fm/u/upgrade_649.png');
    assert.equal(latest.chapters[1].imageUrl, 'https://files.relay.fm/u/snell.png');
    assert.equal(latest.chapters[1].href, 'http://www.relay.fm/snell');
    assert.equal(latest.mediaUrl, 'http://traffic.example.com/upgrade_650.mp3');
    assert.equal(older.mediaUrl, 'http://traffic.example.com/upgrade_649.mp3');
    assert.equal(latest.link, 'http://www.relay.fm/upgrade/650');
    assert.equal(latest.chaptersUrl, 'http://www.relay.fm/upgrade/650/chapters.json');
    assert.equal(latest.transcriptUrl, 'http://www.relay.fm/upgrade/650/transcript.vtt');
    assert.deepEqual(latest.contentLinks, [{ href: 'http://www.relay.fm/upgrade/650/video', label: 'Video' }]);
  });

  it("a chapters file's pictures come over https; its links and non-web pictures do not", () => {
    const chapters = parsePodcasting20JsonChapters({
      version: '1.2.0',
      chapters: [
        { startTime: 0, title: 'Intro', img: 'http://files.relay.fm/u/intro.png', url: 'http://relay.fm/a' },
        { startTime: 60, title: 'Cached', img: 'chapter-image:0f.jpg' },
        { startTime: 120, title: 'Secure', img: 'https://files.relay.fm/u/b.png' },
      ],
    });
    assert.deepEqual(
      chapters.map((c) => [c.imageUrl, c.href]),
      [
        ['https://files.relay.fm/u/intro.png', 'http://relay.fm/a'],
        [undefined, undefined],
        ['https://files.relay.fm/u/b.png', undefined],
      ]
    );
  });

  it("a stored http chapter picture still matches the episode's artwork, so the show's cover stays the fallback (round 1)", () => {
    // Astra F9, Carbon F3: the chapter and the episode share one http picture saved before 1.0.6.
    const podcast = { artworkUrl: 'https://files.relay.fm/u/show.png', settings: {} };
    const shared = 'http://files.relay.fm/u/ep_650.png';
    const chapter = { id: 'p20_0_0', startMs: 0, title: 'Intro', imageUrl: shared };
    const picture = chapterPictureUrl(chapter, undefined);
    assert.equal(picture, 'https://files.relay.fm/u/ep_650.png');
    const episodeArtwork = resolveEpisodeArtwork({ artworkUrl: shared }, podcast);
    const artworkUri = resolveChapterArtwork(picture, episodeArtwork, false);
    // player.tsx: the fallback is the show's cover only when the picture is the episode's artwork.
    const fallback = artworkUri === episodeArtwork ? resolvePodcastArtwork(podcast) : episodeArtwork;
    assert.equal(fallback, 'https://files.relay.fm/u/show.png');
    const playerSrc = fs.readFileSync(path.resolve(__dirname, '../../../src/app/player.tsx'), 'utf8');
    assert.ok(
      playerSrc.includes('const fallbackArtwork = artworkUri === episodeArtwork ? resolvePodcastArtwork(podcast) : episodeArtwork;')
    );
  });

  it('artwork saved before this rule shows over https, without a refresh', () => {
    const podcast = { artworkUrl: 'http://files.relay.fm/u/upgrade_artwork.png', settings: {} };
    assert.equal(resolvePodcastArtwork(podcast), 'https://files.relay.fm/u/upgrade_artwork.png');
    assert.equal(
      resolveEpisodeArtwork({ artworkUrl: ' http://files.relay.fm/u/upgrade_650.png ' }, podcast),
      'https://files.relay.fm/u/upgrade_650.png'
    );
    assert.equal(resolveEpisodeArtwork({}, podcast), 'https://files.relay.fm/u/upgrade_artwork.png');
    const custom = { ...podcast, settings: { customArtworkUrl: 'http://me.example.com/mine.jpg' } };
    assert.equal(resolveEpisodeArtwork({ artworkUrl: 'https://x.example.com/e.jpg' }, custom), 'https://me.example.com/mine.jpg');
    assert.equal(resolvePodcastArtwork({ artworkUrl: '  ', settings: {} }), undefined);
    assert.equal(resolveEpisodeArtwork(null, null), undefined);
    // The artwork view upgrades whatever it is given: chapter pictures and search results too.
    const viewSrc = fs.readFileSync(path.resolve(__dirname, '../../../src/components/PodcastArtwork.tsx'), 'utf8');
    assert.match(viewSrc, /const cleanUri = secureImageUrl\(uri\) \|\| undefined;/);
    assert.match(viewSrc, /const cleanFallbackUri = secureImageUrl\(fallbackUri\) \|\| undefined;/);
  });
});

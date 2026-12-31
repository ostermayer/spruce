import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  extractChaptersFromShowNotes,
  parsePodcastFeedXml,
  parsePodcasting20JsonChapters,
  parseTranscript,
} from '../parser/feedParser';
import { exportOpml, parseOpml } from '../parser/opml';
import { priorityRank, priorityValueOf } from '../library/podcastPriority';
import { getBacklogIndex, isBacklogEpisode } from '../library/backlog';
import {
  countPlaylistMatches,
  createBuiltInPlaylists,
  DEFAULT_SMART_RULES,
  episodeMatchesSmartRules,
  evaluatePlaylist,
  evaluatePlaylistSummary,
  matchesSmartRulesApartFromPlayStatus,
  nextSmartRulesAgeExpiryMs,
  sortEpisodesForPlaylist,
} from '../playlists/smartPlaylistEngine';
import {
  clampSpeedForMediaType,
  normalizeSmartSkipMode,
  resolveEffectiveDownloadRules,
  resolveEffectivePlaybackRules,
  selectEpisodesForAutoDownload,
  selectEpisodesForRetentionCleanup,
  selectSmartPlaylistAutoDownloadIds,
} from '../downloads/retentionRules';
import {
  detectSponsorChapters,
  detectSponsorTranscriptSegments,
  findActiveManualAdSegment,
  findContainingAdSegment,
  findSmartSkipTarget,
  formatAdDurationShort,
  isSmartSkipSegmentDismissed,
  resolveEpisodeAdSegments,
} from '../playback/smartSkip';
import {
  findActiveChapterIndex,
  isPastChapterEnd,
  resolveChapterArtwork,
  findActiveTimestampIndex,
  getNextChapter,
  getPreviousChapter,
  sortChaptersByStart,
} from '../playback/chapterNavigation';
import {
  buildBasicAuthHeader,
  buildScopedBasicAuthHeader,
  extractCredentialsFromUrl,
  formatDurationCompact,
  formatRemainingCompact,
  formatSpeedFraction,
  formatTimeMs,
  normalizeFeedUrl,
  parseDurationToMs,
  safeDecodeParam,
  stripHtmlToText,
  tokenizeShowNotes,
  volumeFromAdjustment,
} from '../utils/formatters';
import { parseShowNotes } from '../utils/showNotesDocument';
import { computePcmRms } from '../playback/pcmLevel';
import { METER_STALL_MS, SilenceSampleDecision, SilenceTrimmer } from '../playback/silenceTrimmer';
import { AdaptiveThreshold } from '../playback/silenceThreshold';
import {
  computeTrimBoostRate,
  isSmartSpeedRateCapped,
  normalizeSmartSpeedLevel,
  SMART_SPEED_PROFILES,
} from '../playback/smartSpeedProfiles';
import { normalizeBackupPlaylist, normalizeBackupSettings } from '../sync/backupValidation';
import {
  applySoftLimiter,
  computeBidirectionalAgcTargetDb,
  computePeakProtectionDb,
  designHighPassBiquad,
  designPeakingEqBiquad,
  VOICE_BOOST_SPECS,
  VoiceBoostLeveler,
} from '../playback/voiceBoost';
import {
  buildCarPlayLibrarySnapshot,
  buildCarPlayNowPlayingPayload,
  formatCarPlayEpisodeSubtitle,
  getNextCarPlaySpeed,
} from '../carplay/carplayModel';
import { resolveEpisodeArtwork, resolvePodcastArtwork } from '../utils/artwork';
import {
  ACCENT_TINT_OPTIONS,
  BASE_THEME_OPTIONS,
  getActiveStyleLabel,
  PINE_TYPOGRAPHY,
  resolveTheme,
  STYLE_COMBO_PRESETS,
} from '../../theme/themeModel';
import {
  clampSwipeTranslation,
  getEpisodeSwipeActionConfig,
  resolveSwipeOutcome,
} from '../../components/swipeMath';
import {
  extractFilenameFromContentDisposition,
  inferImportedMediaMetadata,
  looksLikeHtmlDocument,
  validateDirectMediaUrl,
  validateDownloadedMediaHeaders,
} from '../downloads/urlImportUtils';
import {
  evaluateNetworkDownloadPolicy,
  evaluateNetworkStreamPolicy,
  getNetworkDownloadBlockKind,
  isHlsStreamUrl,
} from '../downloads/networkPolicy';
import { resolvePlayerTapZone } from '../playback/playerGestures';
import {
  buildPodcastIndexHeaders,
  mapPodcastIndexFeed,
  sha1Hex,
} from '../discovery/podcastIndexClient';
import {
  fetchTopPodcastsChart,
  isPrivateFeedUrl,
  lookupFreshPodcastArtwork,
  mergeDirectoryResults,
  upgradeArtworkResolution,
} from '../discovery/directoryService';
import { AppleChartEntry, buildRankedChart } from '../discovery/topChart';
import {
  buildCloudBackupSnapshot,
  parseCloudBackupSnapshot,
  serializeCloudBackupSnapshot,
  shouldAutoRestoreCloudBackup,
} from '../storage/cloudBackupModel';
import {
  canonicalizeGPodderServerUrl,
  parsePineBackup,
  performGPodderSync,
  serializePineBackup,
} from '../sync/gpodderSync';
import {
  buildLocalPearSnapshot,
  formatPearPairingLink,
  generatePearSyncKey,
  mergePearSnapshots,
  parsePearPairingInput,
  PearSyncSnapshot,
} from '../sync/pearSyncModel';
import {
  computeNextRefreshAtError,
  computeNextRefreshAtSuccess,
  DORMANT_INTERVAL_MS,
  estimatePodcastCadenceMs,
  selectDuePodcasts,
} from '../refresh/adaptiveScheduler';
import {
  DEFAULT_GLOBAL_SETTINGS,
  DEFAULT_PODCAST_SETTINGS,
  DirectoryPodcast,
  Episode,
  getEpisodePlayStatus,
  Playlist,
  PlaylistSortOrder,
  Podcast,
  SmartPlaylistRules,
  SmartSpeedLevel,
} from '../../models/types';

const SAMPLE_RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"
  xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"
  xmlns:podcast="https://podcastindex.org/namespace/1.0"
  xmlns:psc="http://podlove.org/simple-chapters"
  xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>Pine Tech Weekly</title>
    <link>https://pinetech.example.com</link>
    <description><![CDATA[<p>Deep dives into <b>open-source</b> mobile audio.</p>]]></description>
    <itunes:author>Forest Labs</itunes:author>
    <itunes:image href="https://pinetech.example.com/cover.jpg" />
    <itunes:explicit>no</itunes:explicit>
    <itunes:category text="Technology" />
    <podcast:funding url="https://pinetech.example.com/support">Support the Show</podcast:funding>
    <item>
      <title>Ep 10: Enhanced Chapters &amp; Transcripts</title>
      <guid>ep-10-guid</guid>
      <pubDate>Tue, 01 Dec 2026 10:00:00 GMT</pubDate>
      <itunes:duration>01:15:30</itunes:duration>
      <itunes:season>2</itunes:season>
      <itunes:episode>10</itunes:episode>
      <enclosure url="https://cdn.example.com/ep10.mp3" length="45000000" type="audio/mpeg" />
      <podcast:chapters url="https://cdn.example.com/ep10.chapters.json" type="application/json+chapters" />
      <podcast:transcript url="https://cdn.example.com/ep10.srt" type="application/srt" />
      <psc:chapters>
        <psc:chapter start="00:00:00" title="Intro" />
        <psc:chapter start="00:10:00" title="RSS Architecture" href="https://antennapod.org" />
        <psc:chapter start="00:45:00" title="Downcast UX" />
      </psc:chapters>
      <description><![CDATA[<p>Check out <a href="https://downcastapp.com/">Downcast</a> at 10:00!</p>]]></description>
    </item>
    <item>
      <title>Ep 9: Video Walkthrough</title>
      <guid>ep-9-guid</guid>
      <pubDate>Mon, 23 Nov 2026 10:00:00 GMT</pubDate>
      <itunes:duration>1800</itunes:duration>
      <enclosure url="https://cdn.example.com/ep9.mp4" length="120000000" type="video/mp4" />
      <description>00:00 Start
05:30 Smart Playlists
18:45 Wrap-up</description>
    </item>
    <item>
      <title>Ep 10 Duplicate Should Be Ignored</title>
      <guid>ep-10-guid</guid>
      <enclosure url="https://cdn.example.com/ep10-dup.mp3" length="123" type="audio/mpeg" />
    </item>
    <item>
      <title>Undated Bonus Clip</title>
      <guid>ep-undated</guid>
      <enclosure url="https://cdn.example.com/bonus.mp3" length="1234" type="audio/mpeg" />
    </item>
  </channel>
</rss>`;

const SAMPLE_ATOM = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Atom Radio</title>
  <subtitle>Weekly Atom feed</subtitle>
  <author><name>Jane Doe</name></author>
  <link rel="alternate" href="https://atomradio.example.com" />
  <entry>
    <id>atom-entry-1</id>
    <title>Pilot Broadcast</title>
    <published>2026-11-30T12:00:00Z</published>
    <link rel="enclosure" href="https://atomradio.example.com/ep1.m4a" type="audio/mp4" length="12000000" />
    <summary>First atom episode</summary>
  </entry>
</feed>`;

function makePodcast(overrides: Partial<Podcast> = {}): Podcast {
  return {
    id: 'pod_1',
    feedUrl: 'https://example.com/feed.xml',
    title: 'Sample Podcast',
    author: 'Author',
    description: '',
    artworkUrl: '',
    categories: [],
    explicit: false,
    lastRefreshedAt: 0,
    subscribedAt: 0,
    updatedAt: 1000,
    settings: { ...DEFAULT_PODCAST_SETTINGS },
    ...overrides,
  };
}

function makeEpisode(overrides: Partial<Episode> = {}): Episode {
  return {
    id: 'ep_1',
    podcastId: 'pod_1',
    guid: 'guid_1',
    title: 'Episode 1',
    description: '',
    pubDate: 1_800_000_000_000,
    durationMs: 20 * 60_000,
    positionMs: 0,
    mediaUrl: 'https://cdn.example.com/ep1.mp3',
    mediaType: 'audio',
    mimeType: 'audio/mpeg',
    fileSizeBytes: 10_000_000,
    isPlayed: false,
    isStarred: false,
    downloadStatus: 'not_downloaded',
    downloadProgress: 0,
    chapters: [],
    bookmarks: [],
    addedAt: 1_800_000_000_000,
    ...overrides,
  };
}

describe('AntennaPod-inspired Feed Parser', () => {
  it('parses RSS 2.0 with Podcasting 2.0 tags, Podlove chapters, video detection, GUID deduplication, and undated pubDate=0', () => {
    const res = parsePodcastFeedXml(SAMPLE_RSS, 'https://pinetech.example.com/feed.xml');
    assert.equal(res.podcast.title, 'Pine Tech Weekly');
    assert.equal(res.podcast.author, 'Forest Labs');
    assert.equal(res.podcast.artworkUrl, 'https://pinetech.example.com/cover.jpg');
    assert.equal(res.podcast.fundingUrl, 'https://pinetech.example.com/support');
    assert.equal(res.podcast.fundingLabel, 'Support the Show');
    assert.deepEqual(res.podcast.categories, ['Technology']);

    // Deduplicated: 3 unique items, duplicate guid ignored
    assert.equal(res.episodes.length, 3);

    const ep10 = res.episodes[0];
    assert.equal(ep10.guid, 'ep-10-guid');
    assert.equal(ep10.mediaType, 'audio');
    assert.equal(ep10.durationMs, (3600 + 15 * 60 + 30) * 1000);
    assert.equal(ep10.season, 2);
    assert.equal(ep10.episodeNumber, 10);
    assert.equal(ep10.chaptersUrl, 'https://cdn.example.com/ep10.chapters.json');
    assert.equal(ep10.transcriptUrl, 'https://cdn.example.com/ep10.srt');
    assert.equal(ep10.chapters.length, 3);
    assert.equal(ep10.chapters[1].title, 'RSS Architecture');
    assert.equal(ep10.chapters[1].startMs, 600000);
    assert.equal(ep10.chapters[1].endMs, 2700000);

    const ep9 = res.episodes[1];
    assert.equal(ep9.mediaType, 'video');
    assert.equal(ep9.durationMs, 1800000);
    assert.equal(ep9.chapters.length, 3);
    assert.equal(ep9.chapters[1].title, 'Smart Playlists');
    assert.equal(ep9.chapters[1].startMs, 330000);

    // Undated item must NOT jump to Date.now() — pubDate stays 0
    const undated = res.episodes[2];
    assert.equal(undated.guid, 'ep-undated');
    assert.equal(undated.pubDate, 0);
  });

  it('parses Atom 1.0 feeds with enclosure links', () => {
    const res = parsePodcastFeedXml(SAMPLE_ATOM, 'https://atomradio.example.com/atom.xml');
    assert.equal(res.podcast.title, 'Atom Radio');
    assert.equal(res.podcast.author, 'Jane Doe');
    assert.equal(res.episodes.length, 1);
    assert.equal(res.episodes[0].mediaUrl, 'https://atomradio.example.com/ep1.m4a');
    assert.equal(res.episodes[0].fileSizeBytes, 12000000);
  });

  it('parses Podcasting 2.0 JSON chapters and skips toc=false items', () => {
    const chapters = parsePodcasting20JsonChapters({
      version: '1.2.0',
      chapters: [
        { startTime: 0, title: 'Opening' },
        { startTime: 120, title: 'Hidden Ad', toc: false },
        { startTime: 300, title: 'Main Topic', img: 'https://cdn.example.com/ch2.png' },
      ],
    });
    assert.equal(chapters.length, 2);
    assert.equal(chapters[0].endMs, 300000);
    assert.equal(chapters[1].imageUrl, 'https://cdn.example.com/ch2.png');
  });

  it('parses SRT and Podcasting 2.0 JSON transcripts', () => {
    const srt = `1
00:00:01,000 --> 00:00:04,500
Hello Pine listeners!

2
00:00:05,000 --> 00:00:09,000
<v Host>Welcome back.`;

    const cues = parseTranscript(srt, 'application/srt');
    assert.equal(cues.length, 2);
    assert.equal(cues[0].startMs, 1000);
    assert.equal(cues[1].speaker, 'Host');
    assert.equal(cues[1].text, 'Welcome back.');

    const jsonCues = parseTranscript(
      JSON.stringify({
        segments: [{ startTime: 12.5, endTime: 15, speaker: 'Guest', body: 'Great!' }],
      }),
      'application/json'
    );
    assert.equal(jsonCues.length, 1);
    assert.equal(jsonCues[0].startMs, 12500);
    assert.equal(jsonCues[0].speaker, 'Guest');
  });

  it('extracts show-notes chapters only when >= 2 markers exist', () => {
    assert.equal(extractChaptersFromShowNotes('01:00 Only one').length, 0);
    const ch = extractChaptersFromShowNotes('00:00 Intro\n12:30 - Deep Dive');
    assert.equal(ch.length, 2);
    assert.equal(ch[1].title, 'Deep Dive');
  });
});

describe('OPML Importer & Exporter', () => {
  it('round-trips podcasts, strips credentials, preserves case-sensitive query tokens, and handles empty body', () => {
    const podcasts: Podcast[] = [
      makePodcast({
        id: 'pod_1',
        feedUrl: 'https://user:secret@Example.COM/Feed?token=AbCdEf123',
        title: 'Show & Tell',
      }),
      makePodcast({
        id: 'pod_imp',
        feedUrl: 'pine://imported-media',
        title: 'Imported Media',
        isImportedMedia: true,
      }),
    ];

    const xml = exportOpml(podcasts);
    assert.ok(xml.includes('Show &amp; Tell'));
    assert.ok(!xml.includes('pine://imported-media'));
    assert.ok(!xml.includes('secret'));
    assert.ok(xml.includes('token=AbCdEf123'));

    const parsed = parseOpml(xml);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].title, 'Show & Tell');
    assert.equal(parsed[0].xmlUrl, 'https://example.com/Feed?token=AbCdEf123');

    // Empty OPML body returns [] instead of throwing
    assert.deepEqual(parseOpml('<opml version="2.0"><body /></opml>'), []);
  });
});

describe('Downcast Smart Playlist Engine', () => {
  const now = 1_800_000_000_000;
  const day = 86_400_000;

  const podHigh = makePodcast({
    id: 'p_high',
    feedUrl: 'https://a.example/feed',
    title: 'News Daily',
    settings: { ...DEFAULT_PODCAST_SETTINGS, priority: priorityValueOf('high') },
  });
  const podLow = makePodcast({
    id: 'p_low',
    feedUrl: 'https://b.example/feed',
    title: 'Long History',
    settings: { ...DEFAULT_PODCAST_SETTINGS, priority: priorityValueOf('low') },
  });
  const podcastsById = { [podHigh.id]: podHigh, [podLow.id]: podLow };

  const episodes: Episode[] = [
    makeEpisode({
      id: 'e1',
      podcastId: 'p_low',
      pubDate: now - 1000,
      durationMs: 75 * 60_000,
      downloadStatus: 'downloaded',
    }),
    makeEpisode({
      id: 'e2',
      podcastId: 'p_high',
      pubDate: now - 2 * day,
      durationMs: 12 * 60_000,
      positionMs: 60_000,
      downloadStatus: 'downloaded',
    }),
    makeEpisode({
      id: 'e3',
      podcastId: 'p_high',
      pubDate: now - 15 * day,
      isPlayed: true,
      isStarred: true,
      mediaType: 'video',
    }),
  ];

  it('sorts by Podcast Priority then Newest and enforces Smart Playlist rules', () => {
    const commute: Playlist = {
      id: 'pl_commute',
      name: 'Commute',
      icon: 'car',
      isSmart: true,
      sortOrder: 'priority_then_newest',
      continuousPlay: true,
      rules: {
        ...DEFAULT_SMART_RULES,
        playStatus: 'unplayed_or_in_progress',
        downloadStatus: 'downloaded',
      },
      manualEpisodeIds: [],
      displayOrder: 0,
      createdAt: now,
      updatedAt: now,
    };

    const result = evaluatePlaylist(commute, episodes, podcastsById, now);
    assert.deepEqual(
      result.map((e) => e.id),
      ['e2', 'e1']
    );
  });

  it('supports podcast include/exclude, duration, age, starred, video, play status threshold, and built-in playlists', () => {
    assert.equal(getEpisodePlayStatus(makeEpisode({ positionMs: 0 })), 'unplayed');
    assert.equal(getEpisodePlayStatus(makeEpisode({ positionMs: 500 })), 'in_progress');
    assert.equal(getEpisodePlayStatus(makeEpisode({ isPlayed: true })), 'played');

    const builtIns = createBuiltInPlaylists();
    assert.equal(builtIns[0].id, 'pl_unplayed');
    assert.equal(builtIns[0].name, 'Unplayed');
    const starredPl = builtIns.find((p) => p.id === 'pl_starred')!;
    assert.deepEqual(
      evaluatePlaylist(starredPl, episodes, podcastsById, now).map((e) => e.id),
      ['e3']
    );

    const shortRecent: Playlist = {
      id: 'pl_short',
      name: 'Quick',
      icon: 'flash',
      isSmart: true,
      sortOrder: 'newest_first',
      continuousPlay: true,
      rules: {
        ...DEFAULT_SMART_RULES,
        podcastScope: 'exclude',
        podcastIds: ['p_low'],
        duration: 'under_15m',
        age: '7d',
      },
      manualEpisodeIds: [],
      displayOrder: 1,
      createdAt: now,
      updatedAt: now,
    };
    assert.deepEqual(
      evaluatePlaylist(shortRecent, episodes, podcastsById, now).map((e) => e.id),
      ['e2']
    );
  });

  it('preserves explicit manual ordering in manual playlists', () => {
    const manual: Playlist = {
      id: 'pl_manual',
      name: 'Road Trip',
      icon: 'list',
      isSmart: false,
      sortOrder: 'manual',
      continuousPlay: true,
      manualEpisodeIds: ['e3', 'e1'],
      displayOrder: 2,
      createdAt: now,
      updatedAt: now,
    };
    assert.deepEqual(
      evaluatePlaylist(manual, episodes, podcastsById, now).map((e) => e.id),
      ['e3', 'e1']
    );
  });

  it('property test: optimized evaluatePlaylist & rule matchers are bit-identical to legacy reference over random libraries and rules', () => {
    const createRng = (seed: number) => {
      let a = seed >>> 0;
      return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    };
    const pick = <T,>(rng: () => number, arr: readonly T[]): T =>
      arr[Math.floor(rng() * arr.length)];

    // Verbatim legacy reference implementation for equivalence verification
    const legacyMatchesPlayStatus = (ep: Episode, filter: SmartPlaylistRules['playStatus']) => {
      if (filter === 'any') return true;
      const st = getEpisodePlayStatus(ep);
      if (filter === 'unplayed') return st === 'unplayed';
      if (filter === 'in_progress') return st === 'in_progress';
      if (filter === 'played') return st === 'played';
      if (filter === 'unplayed_or_in_progress') return st === 'unplayed' || st === 'in_progress';
      return true;
    };
    const legacyChecksApart = (ep: Episode, rules: SmartPlaylistRules, nowMs: number) => {
      const checks: boolean[] = [];
      if (rules.downloadStatus !== 'any') {
        checks.push(
          rules.downloadStatus === 'downloaded'
            ? ep.downloadStatus === 'downloaded'
            : ep.downloadStatus !== 'downloaded'
        );
      }
      if (rules.mediaType !== 'any') checks.push(ep.mediaType === rules.mediaType);
      if (rules.starred !== 'any') {
        checks.push(rules.starred === 'starred' ? ep.isStarred : !ep.isStarred);
      }
      if (rules.age !== 'any') {
        const ageMs = nowMs - ep.pubDate;
        const d = 86_400_000;
        checks.push(
          rules.age === '24h'
            ? ageMs <= d
            : rules.age === '7d'
              ? ageMs <= 7 * d
              : rules.age === '30d'
                ? ageMs <= 30 * d
                : rules.age === '90d'
                  ? ageMs <= 90 * d
                  : true
        );
      }
      if (rules.duration !== 'any') {
        if (ep.durationMs <= 0) {
          checks.push(false);
        } else {
          const mins = ep.durationMs / 60_000;
          checks.push(
            rules.duration === 'under_15m'
              ? mins < 15
              : rules.duration === 'under_30m'
                ? mins < 30
                : rules.duration === 'under_60m'
                  ? mins < 60
                  : rules.duration === 'over_60m'
                    ? mins >= 60
                    : true
          );
        }
      }
      return checks;
    };
    const legacyCombine = (checks: boolean[], mode: SmartPlaylistRules['matchMode']) =>
      checks.length === 0 ? true : mode === 'all' ? checks.every(Boolean) : checks.some(Boolean);
    const legacyInScope = (ep: Episode, rules: SmartPlaylistRules) => {
      if (rules.podcastScope === 'include') return rules.podcastIds.includes(ep.podcastId);
      if (rules.podcastScope === 'exclude') return !rules.podcastIds.includes(ep.podcastId);
      return true;
    };
    const legacyMatchesSmart = (
      ep: Episode,
      rules: SmartPlaylistRules,
      nowMs: number,
      backlog?: ReturnType<typeof getBacklogIndex>
    ) => {
      if (!legacyInScope(ep, rules)) return false;
      const checks = legacyChecksApart(ep, rules, nowMs);
      if (rules.playStatus !== 'any') {
        const isBacklog = backlog !== undefined && isBacklogEpisode(ep, backlog);
        checks.push(!isBacklog && legacyMatchesPlayStatus(ep, rules.playStatus));
      }
      return legacyCombine(checks, rules.matchMode);
    };
    const legacyMatchesApart = (ep: Episode, rules: SmartPlaylistRules, nowMs: number) => {
      if (!legacyInScope(ep, rules)) return false;
      const checks = legacyChecksApart(ep, rules, nowMs);
      if (rules.playStatus !== 'any') checks.push(true);
      return legacyCombine(checks, rules.matchMode);
    };
    const legacyEvaluate = (
      playlist: Playlist,
      allEpisodes: Episode[],
      podsById: Record<string, Podcast>,
      nowMs: number
    ): Episode[] => {
      const epDate = (e: Episode) => e.pubDate || e.addedAt;
      const byIdCmp = (a: Episode, b: Episode) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      const newest = (a: Episode, b: Episode) => epDate(b) - epDate(a) || byIdCmp(a, b);
      const oldest = (a: Episode, b: Episode) => epDate(a) - epDate(b) || byIdCmp(a, b);
      const sortEps = (eps: Episode[], order: PlaylistSortOrder) => {
        const title = (e: Episode) => podsById[e.podcastId]?.title ?? '';
        const copy = [...eps];
        switch (order) {
          case 'newest_first':
            return copy.sort(newest);
          case 'oldest_first':
            return copy.sort(oldest);
          case 'priority_then_newest':
            return copy.sort(
              (a, b) =>
                priorityRank(podsById[a.podcastId]) - priorityRank(podsById[b.podcastId]) ||
                newest(a, b)
            );
          case 'priority_then_oldest':
            return copy.sort(
              (a, b) =>
                priorityRank(podsById[a.podcastId]) - priorityRank(podsById[b.podcastId]) ||
                oldest(a, b)
            );
          case 'shortest_first':
            return copy.sort(
              (a, b) =>
                (a.durationMs || Number.MAX_SAFE_INTEGER) -
                  (b.durationMs || Number.MAX_SAFE_INTEGER) || newest(a, b)
            );
          case 'longest_first':
            return copy.sort((a, b) => b.durationMs - a.durationMs || newest(a, b));
          case 'podcast_title':
            return copy.sort(
              (a, b) => title(a).localeCompare(title(b)) || newest(a, b)
            );
          case 'manual':
          default:
            return copy;
        }
      };

      if (!playlist.isSmart) {
        const byId = new Map<string, Episode>();
        for (const ep of allEpisodes) byId.set(ep.id, ep);
        const list: Episode[] = [];
        for (const id of playlist.manualEpisodeIds) {
          const ep = byId.get(id);
          if (ep) list.push(ep);
        }
        if (playlist.sortOrder === 'manual') return list;
        return sortEps(list, playlist.sortOrder);
      }
      const rules = playlist.rules ?? DEFAULT_SMART_RULES;
      const backlog =
        rules.playStatus === 'any' ? undefined : getBacklogIndex(podsById, allEpisodes);
      const matched = allEpisodes.filter(
        (ep) => !ep.isArchived && legacyMatchesSmart(ep, rules, nowMs, backlog)
      );
      const sorted = sortEps(matched, playlist.sortOrder);
      if (rules.maxEpisodes && rules.maxEpisodes > 0) return sorted.slice(0, rules.maxEpisodes);
      return sorted;
    };

    const titles = [
      '',
      'Alpha',
      'alpha',
      'Beta',
      'Café',
      'Cafe\u0301',
      'News',
      'News',
      'Über',
      'Ångström',
      '100 Stories',
      'Zebra',
    ];
    const priorities = [
      priorityValueOf('top'),
      priorityValueOf('high'),
      priorityValueOf('medium_high'),
      priorityValueOf('medium'),
      priorityValueOf('normal'),
      priorityValueOf('low'),
      priorityValueOf('last'),
      100,
      99,
      -5,
    ];
    const matchModes: SmartPlaylistRules['matchMode'][] = ['all', 'any'];
    const scopes: SmartPlaylistRules['podcastScope'][] = ['all', 'include', 'exclude'];
    const playStatuses: SmartPlaylistRules['playStatus'][] = [
      'any',
      'unplayed',
      'in_progress',
      'played',
      'unplayed_or_in_progress',
    ];
    const dlStatuses: SmartPlaylistRules['downloadStatus'][] = [
      'any',
      'downloaded',
      'not_downloaded',
    ];
    const mediaTypes: SmartPlaylistRules['mediaType'][] = ['any', 'audio', 'video'];
    const starredOpts: SmartPlaylistRules['starred'][] = ['any', 'starred', 'unstarred'];
    const ageOpts: SmartPlaylistRules['age'][] = ['any', '24h', '7d', '30d', '90d'];
    const durOpts: SmartPlaylistRules['duration'][] = [
      'any',
      'under_15m',
      'under_30m',
      'under_60m',
      'over_60m',
    ];
    const sortOrders: PlaylistSortOrder[] = [
      'newest_first',
      'oldest_first',
      'priority_then_newest',
      'priority_then_oldest',
      'shortest_first',
      'longest_first',
      'podcast_title',
      'manual',
    ];
    const maxEpOpts: (number | null)[] = [null, 0, 1, 5, 15];
    const epDlValues: Episode['downloadStatus'][] = [
      'downloaded',
      'not_downloaded',
      'queued',
      'downloading',
      'failed',
    ];

    const rng = createRng(0x5eeda11);
    const nowMs = 1_800_000_000_000;

    for (let libIdx = 0; libIdx < 25; libIdx++) {
      const podCount = 6 + Math.floor(rng() * 8);
      const podsById: Record<string, Podcast> = {};
      const podIds: string[] = [];
      for (let p = 0; p < podCount; p++) {
        const id = `pod_${libIdx}_${p}`;
        podIds.push(id);
        podsById[id] = makePodcast({
          id,
          feedUrl: `https://example.test/${id}.xml`,
          title: pick(rng, titles),
          isImportedMedia: rng() < 0.1,
          subscribedAt: rng() < 0.3 ? 0 : nowMs - Math.floor(rng() * 45) * day,
          settings: {
            ...DEFAULT_PODCAST_SETTINGS,
            priority: pick(rng, priorities),
          },
        });
      }

      const epCount = 30 + Math.floor(rng() * 35);
      const libEps: Episode[] = [];
      const agePool = [
        -3_600_000,
        0,
        12 * 3_600_000,
        day,
        day + 1,
        5 * day,
        7 * day,
        20 * day,
        30 * day + 1000,
        60 * day,
        120 * day,
      ];
      const durPool = [
        0,
        5 * 60_000,
        15 * 60_000,
        25 * 60_000,
        30 * 60_000,
        59 * 60_000,
        60 * 60_000,
        90 * 60_000,
      ];

      for (let e = 0; e < epCount; e++) {
        const podId = rng() < 0.08 ? 'pod_orphan' : pick(rng, podIds);
        const pubOffset = pick(rng, agePool);
        const pubDate = rng() < 0.1 ? 0 : nowMs - pubOffset;
        const durationMs = pick(rng, durPool);
        const isPlayed = rng() < 0.3;
        const positionMs = isPlayed
          ? durationMs
          : rng() < 0.35
            ? Math.max(1000, Math.floor((durationMs || 600_000) * rng()))
            : 0;
        libEps.push(
          makeEpisode({
            id: `ep_${libIdx}_${String(e).padStart(3, '0')}`,
            podcastId: podId,
            pubDate,
            addedAt: nowMs - Math.floor(rng() * 100) * day,
            durationMs,
            positionMs,
            isPlayed,
            isStarred: rng() < 0.25,
            isArchived: rng() < 0.12,
            mediaType: rng() < 0.2 ? 'video' : 'audio',
            downloadStatus: pick(rng, epDlValues),
            listenerTouchedAt: rng() < 0.15 ? nowMs - 1000 : undefined,
          })
        );
      }

      const backlog = getBacklogIndex(podsById, libEps);

      for (let plIdx = 0; plIdx < 25; plIdx++) {
        const isSmart = plIdx < 20;
        const subsetIds = podIds.filter(() => rng() < 0.45);
        const rules: SmartPlaylistRules =
          plIdx === 0 || plIdx === 1
            ? {
                ...DEFAULT_SMART_RULES,
                matchMode: plIdx === 0 ? 'all' : 'any',
                podcastScope: 'all',
                podcastIds: [],
                playStatus: 'any',
                downloadStatus: 'any',
                mediaType: 'any',
                starred: 'any',
                age: 'any',
                duration: 'any',
                maxEpisodes: null,
              }
            : {
                matchMode: pick(rng, matchModes),
                podcastScope: pick(rng, scopes),
                podcastIds: subsetIds,
                playStatus: pick(rng, playStatuses),
                downloadStatus: pick(rng, dlStatuses),
                mediaType: pick(rng, mediaTypes),
                starred: pick(rng, starredOpts),
                age: pick(rng, ageOpts),
                duration: pick(rng, durOpts),
                maxEpisodes: pick(rng, maxEpOpts),
                autoDownloadMatching: false,
              };

        const manualIds =
          plIdx === 20
            ? []
            : Array.from({ length: Math.floor(rng() * 12) }, () =>
                rng() < 0.15 ? 'missing_ep' : pick(rng, libEps).id
              );

        const playlist: Playlist = {
          id: `pl_${libIdx}_${plIdx}`,
          name: `Playlist ${plIdx}`,
          icon: 'list',
          isSmart,
          isBuiltIn: false,
          sortOrder: pick(rng, sortOrders),
          continuousPlay: true,
          rules: isSmart ? rules : undefined,
          manualEpisodeIds: isSmart ? [] : manualIds,
          displayOrder: plIdx,
          createdAt: nowMs,
          updatedAt: nowMs,
        };

        const expected = legacyEvaluate(playlist, libEps, podsById, nowMs);
        const actual = evaluatePlaylist(playlist, libEps, podsById, nowMs);
        assert.deepEqual(
          actual.map((ep) => ep.id),
          expected.map((ep) => ep.id),
          `evaluatePlaylist mismatch lib=${libIdx} pl=${plIdx}`
        );

        assert.equal(
          countPlaylistMatches({
            isSmart,
            rules: playlist.rules,
            manualEpisodeIds: playlist.manualEpisodeIds,
            episodes: libEps,
            podcastsById: podsById,
            nowMs,
          }),
          expected.length,
          `countPlaylistMatches mismatch lib=${libIdx} pl=${plIdx}`
        );

        const expectedRemainingMs = expected.reduce(
          (acc, ep) =>
            ep.durationMs <= 0
              ? acc
              : acc + Math.max(0, ep.durationMs - (ep.isPlayed ? 0 : ep.positionMs)),
          0
        );
        assert.deepEqual(
          evaluatePlaylistSummary(playlist, libEps, podsById, nowMs),
          { count: expected.length, totalRemainingMs: expectedRemainingMs },
          `evaluatePlaylistSummary mismatch lib=${libIdx} pl=${plIdx}`
        );

        if (isSmart) {
          for (let i = 0; i < Math.min(10, libEps.length); i++) {
            const ep = libEps[i];
            assert.equal(
              episodeMatchesSmartRules(ep, rules, nowMs, backlog),
              legacyMatchesSmart(ep, rules, nowMs, backlog),
              `episodeMatchesSmartRules mismatch lib=${libIdx} pl=${plIdx} ep=${ep.id}`
            );
            assert.equal(
              matchesSmartRulesApartFromPlayStatus(ep, rules, nowMs),
              legacyMatchesApart(ep, rules, nowMs),
              `matchesSmartRulesApartFromPlayStatus mismatch lib=${libIdx} pl=${plIdx} ep=${ep.id}`
            );
          }
        }
      }
    }
  });
});

describe('Downcast Auto-Download, Smart Playlist Auto-Download & Retention Rules', () => {
  const now = 1_800_000_000_000;
  const hour = 3_600_000;

  const basePod = makePodcast({
    id: 'pod_r',
    feedUrl: 'https://r.example/feed',
    title: 'Daily Show',
    settings: {
      ...DEFAULT_PODCAST_SETTINGS,
      autoDownload: 'latest_1',
      episodesToKeep: '1',
      autoDeletePlayed: 'after_24h',
      playbackSpeed: 2.5,
      skipIntroSeconds: 30,
    },
  });

  it('resolves per-podcast overrides and clamps native audio vs video speed ceilings', () => {
    const pb = resolveEffectivePlaybackRules(basePod, DEFAULT_GLOBAL_SETTINGS);
    assert.equal(pb.playbackSpeed, 2.0); // Audio ceiling is 2.0x in expo-audio SDK 58
    assert.equal(clampSpeedForMediaType(2.5, 'audio'), 2.0);
    assert.equal(clampSpeedForMediaType(2.5, 'video'), 2.5);
    assert.equal(clampSpeedForMediaType(5.0, 'video'), 3.0);
    assert.equal(pb.skipIntroSeconds, 30);

    const dl = resolveEffectiveDownloadRules(basePod, DEFAULT_GLOBAL_SETTINGS);
    assert.equal(dl.autoDownload, 'latest_1');
    assert.equal(dl.episodesToKeep, '1');
  });

  it('protects starred, active, manually-downloaded, and unknown-playedAt episodes during retention cleanup', () => {
    const eps: Episode[] = [
      makeEpisode({
        id: 'ep_new_not_dl',
        podcastId: 'pod_r',
        pubDate: now - hour,
        downloadStatus: 'not_downloaded',
      }),
      makeEpisode({
        id: 'ep_auto_latest',
        podcastId: 'pod_r',
        pubDate: now - 2 * hour,
        downloadStatus: 'downloaded',
        downloadedAutomatically: true,
      }),
      makeEpisode({
        id: 'ep_auto_excess',
        podcastId: 'pod_r',
        pubDate: now - 3 * hour,
        downloadStatus: 'downloaded',
        downloadedAutomatically: true,
      }),
      makeEpisode({
        id: 'ep_manual_protected',
        podcastId: 'pod_r',
        pubDate: now - 4 * hour,
        downloadStatus: 'downloaded',
        downloadedAutomatically: false, // user manually downloaded -> protected from episodesToKeep!
      }),
      makeEpisode({
        id: 'ep_starred',
        podcastId: 'pod_r',
        pubDate: now - 5 * hour,
        isStarred: true,
        downloadStatus: 'downloaded',
        downloadedAutomatically: true,
      }),
      makeEpisode({
        id: 'ep_played_old',
        podcastId: 'pod_r',
        pubDate: now - 6 * hour,
        isPlayed: true,
        playedAt: now - 48 * hour,
        downloadStatus: 'downloaded',
        downloadedAutomatically: true,
      }),
      makeEpisode({
        id: 'ep_played_no_timestamp',
        podcastId: 'pod_r',
        pubDate: now - 7 * hour,
        isPlayed: true,
        playedAt: undefined, // unknown playedAt -> must NOT immediately delete under after_24h!
        downloadStatus: 'downloaded',
        downloadedAutomatically: false,
      }),
    ];

    assert.deepEqual(
      selectEpisodesForAutoDownload(basePod, eps, DEFAULT_GLOBAL_SETTINGS),
      ['ep_new_not_dl']
    );

    // Initial subscribe with autoDownload='all_new' caps to latest 1 instead of entire back catalog
    const allNewPod: Podcast = {
      ...basePod,
      settings: { ...basePod.settings, autoDownload: 'all_new' },
    };
    const twoUnplayed = [
      makeEpisode({ id: 'ep_newest', podcastId: 'pod_r', pubDate: now - hour }),
      makeEpisode({ id: 'ep_older', podcastId: 'pod_r', pubDate: now - 10 * hour }),
    ];
    assert.deepEqual(
      selectEpisodesForAutoDownload(allNewPod, twoUnplayed, DEFAULT_GLOBAL_SETTINGS, undefined, {
        isInitialSubscribe: true,
      }),
      ['ep_newest']
    );

    const cleanupIds = selectEpisodesForRetentionCleanup(
      basePod,
      eps,
      DEFAULT_GLOBAL_SETTINGS,
      null,
      now
    );
    // ep_auto_excess trimmed by episodesToKeep=1; ep_played_old purged by after_24h;
    // ep_played_no_timestamp trimmed by episodesToKeep=1 (played & beyond cap),
    // while ep_manual_protected (unplayed manual download) & ep_starred are PROTECTED.
    assert.deepEqual(cleanupIds.sort(), [
      'ep_auto_excess',
      'ep_played_no_timestamp',
      'ep_played_old',
    ]);

    // With episodesToKeep='all', delayed autoDeletePlayed='after_24h' MUST skip unknown playedAt!
    const keepAllPod: Podcast = {
      ...basePod,
      settings: { ...basePod.settings, episodesToKeep: 'all' },
    };
    const playedOnlyCleanup = selectEpisodesForRetentionCleanup(
      keepAllPod,
      eps,
      DEFAULT_GLOBAL_SETTINGS,
      null,
      now
    );
    assert.deepEqual(playedOnlyCleanup, ['ep_played_old']);

    // With episodesToKeep='all_unplayed', ALL unplayed episodes (even auto-downloaded excess) stay kept,
    // and played episodes strictly obey autoDeletePlayed (including 'never' keeping them forever!).
    const keepAllUnplayedPod: Podcast = {
      ...basePod,
      settings: { ...basePod.settings, episodesToKeep: 'all_unplayed' },
    };
    assert.deepEqual(
      selectEpisodesForRetentionCleanup(
        keepAllUnplayedPod,
        eps,
        DEFAULT_GLOBAL_SETTINGS,
        null,
        now
      ),
      ['ep_played_old']
    );

    const keepAllUnplayedNeverDelPod: Podcast = {
      ...basePod,
      settings: {
        ...basePod.settings,
        episodesToKeep: 'all_unplayed',
        autoDeletePlayed: 'never',
      },
    };
    assert.deepEqual(
      selectEpisodesForRetentionCleanup(
        keepAllUnplayedNeverDelPod,
        eps,
        DEFAULT_GLOBAL_SETTINGS,
        null,
        now
      ),
      []
    );

    // Numeric episodesToKeep caps selectEpisodesForAutoDownload so Latest 5 + Keep 2 queues at most 2!
    const keepCappedPod: Podcast = {
      ...basePod,
      settings: {
        ...basePod.settings,
        autoDownload: 'latest_5',
        episodesToKeep: '2',
      },
    };
    const fiveFreshEps = [1, 2, 3, 4, 5].map((n) =>
      makeEpisode({ id: `cap_${n}`, podcastId: 'pod_r', pubDate: now - n * hour })
    );
    assert.deepEqual(
      selectEpisodesForAutoDownload(keepCappedPod, fiveFreshEps, DEFAULT_GLOBAL_SETTINGS),
      ['cap_1', 'cap_2']
    );
  });

  it('resolves horizontal player stage tap zones for left/right media skip and center play/pause', () => {
    assert.equal(resolvePlayerTapZone(0, 400), 'left');
    assert.equal(resolvePlayerTapZone(139, 400), 'left');
    assert.equal(resolvePlayerTapZone(140, 400), 'center');
    assert.equal(resolvePlayerTapZone(200, 400), 'center');
    assert.equal(resolvePlayerTapZone(260, 400), 'center');
    assert.equal(resolvePlayerTapZone(261, 400), 'right');
    assert.equal(resolvePlayerTapZone(399, 400), 'right');
    assert.equal(resolvePlayerTapZone(50, 0), 'center');
    assert.equal(resolvePlayerTapZone(Number.NaN, 400), 'center');
  });

  it('selects smart playlist auto-download candidates when autoDownloadMatching is true', () => {
    const pl: Playlist = {
      id: 'pl_auto',
      name: 'Auto Commute',
      icon: 'car',
      isSmart: true,
      sortOrder: 'newest_first',
      continuousPlay: true,
      rules: {
        ...DEFAULT_SMART_RULES,
        playStatus: 'unplayed',
        autoDownloadMatching: true,
      },
      manualEpisodeIds: [],
      displayOrder: 0,
      createdAt: now,
      updatedAt: now,
    };
    const eps = [
      makeEpisode({ id: 'a1', podcastId: 'pod_r', downloadStatus: 'not_downloaded' }),
      makeEpisode({ id: 'a2', podcastId: 'pod_r', downloadStatus: 'downloaded' }),
    ];
    const ids = selectSmartPlaylistAutoDownloadIds(
      [pl],
      eps,
      { [basePod.id]: basePod },
      5
    );
    assert.deepEqual(ids, ['a1']);
  });
});

describe('Adaptive Battery-Friendly Background Refresh Scheduler', () => {
  const now = 1_800_000_000_000;
  const hour = 3_600_000;
  const day = 86_400_000;

  it('infers cadence, keeps daily shows crisp, relaxes dormant (>90d) shows to 24h, and backs off errors', () => {
    const dailyEps = [0, 1, 2, 3].map((d) =>
      makeEpisode({ id: `d_${d}`, pubDate: now - d * day })
    );
    assert.equal(estimatePodcastCadenceMs(dailyEps), day);

    const dailyNext = computeNextRefreshAtSuccess({
      podcastEpisodes: dailyEps,
      baseIntervalMinutes: 60,
      adaptiveEnabled: true,
      nowMs: now,
    });
    assert.equal(dailyNext.nextRefreshAt, now + 30 * 60_000); // Daily show stays crisp when base <= 2h

    // When user deliberately picks a slower base refresh (> 2h, e.g. 6h), respect baseMs instead of overriding down to 30m
    const slowBaseDailyNext = computeNextRefreshAtSuccess({
      podcastEpisodes: dailyEps,
      baseIntervalMinutes: 360,
      adaptiveEnabled: true,
      nowMs: now,
    });
    assert.equal(slowBaseDailyNext.nextRefreshAt, now + 360 * 60_000);

    // Weekly show far from expected drop: relaxed = Math.max(baseMs, Math.min(4h, baseMs * 2))
    const weeklyEps = [0, 1, 2, 3].map((w) =>
      makeEpisode({ id: `w_${w}`, pubDate: now - (w * 7 + 1) * day })
    );
    const weeklyNext = computeNextRefreshAtSuccess({
      podcastEpisodes: weeklyEps,
      baseIntervalMinutes: 360,
      adaptiveEnabled: true,
      nowMs: now,
    });
    assert.equal(weeklyNext.nextRefreshAt, now + 360 * 60_000);

    const dormantEps = [makeEpisode({ id: 'old', pubDate: now - 120 * day })];
    const dormantNext = computeNextRefreshAtSuccess({
      podcastEpisodes: dormantEps,
      baseIntervalMinutes: 60,
      adaptiveEnabled: true,
      nowMs: now,
    });
    assert.equal(dormantNext.nextRefreshAt, now + DORMANT_INTERVAL_MS);

    const err1 = computeNextRefreshAtError(0, now);
    const err2 = computeNextRefreshAtError(err1.consecutiveErrors, now);
    const err3 = computeNextRefreshAtError(err2.consecutiveErrors, now);
    assert.equal(err1.nextRefreshAt - now, 5 * 60_000);
    assert.equal(err2.nextRefreshAt - now, 15 * 60_000);
    assert.equal(err3.nextRefreshAt - now, 60 * 60_000);

    // Due podcast selection prioritizes priority & skips fresh shows and imported media
    const dueHigh = makePodcast({
      id: 'p_high',
      nextRefreshAt: now - 1000,
      settings: { ...DEFAULT_PODCAST_SETTINGS, priority: priorityValueOf('top') },
    });
    const dueLow = makePodcast({
      id: 'p_low',
      nextRefreshAt: now - 5000,
      settings: { ...DEFAULT_PODCAST_SETTINGS, priority: priorityValueOf('low') },
    });
    const fresh = makePodcast({
      id: 'p_fresh',
      nextRefreshAt: now + hour,
    });
    const imported = makePodcast({
      id: 'p_imp',
      isImportedMedia: true,
      nextRefreshAt: 0,
    });
    const due = selectDuePodcasts([dueLow, fresh, imported, dueHigh], 60, now);
    assert.deepEqual(
      due.map((p) => p.id),
      ['p_high', 'p_low']
    );
  });
});

describe('Pear / Holepunch Zero-Server P2P Sync CRDT Model', () => {
  it('generates and parses 256-bit keys & spruce://pair (plus legacy pine://pair) links', () => {
    const key = generatePearSyncKey();
    assert.match(key, /^[0-9a-f]{64}$/);
    const link = formatPearPairingLink(key);
    assert.ok(link.startsWith('spruce://pair?key='));
    assert.equal(parsePearPairingInput(link), key);
    assert.equal(parsePearPairingInput(`pine://pair?key=${key}`), key);
    assert.equal(parsePearPairingInput(key.toUpperCase()), key);
    assert.throws(() => parsePearPairingInput('not-a-valid-key'));
  });

  it('merges subscriptions, tombstones, episode progress, bookmark unions, and playlists deterministically without leaking secrets', () => {
    const podA = makePodcast({
      id: 'pod_a',
      feedUrl: 'https://ShowA.example/Feed?k=CaseSensitive',
      title: 'Show A',
      updatedAt: 2000,
      settings: { ...DEFAULT_PODCAST_SETTINGS, playbackSpeed: 1.5, hasPassword: true },
    });
    const epA = makeEpisode({
      id: 'ep_a',
      podcastId: 'pod_a',
      guid: 'g1',
      positionMs: 120_000,
      updatedAt: 2000,
      bookmarks: [{ id: 'bm_local', episodeId: 'ep_a', positionMs: 60_000, note: 'Local note', createdAt: 1500 }],
    });

    const local = buildLocalPearSnapshot({
      deviceId: 'dev_ios',
      podcasts: [podA],
      episodes: [epA],
      playlists: createBuiltInPlaylists(),
      tombstones: { unsubscribedFeeds: {}, deletedPlaylists: {} },
    });

    // Security check: hasPassword / passwords never appear in snapshot
    assert.ok(!JSON.stringify(local).includes('hasPassword'));

    const remotePodB = makePodcast({
      id: 'pod_b',
      feedUrl: 'https://showb.example/rss',
      title: 'Show B',
      updatedAt: 3000,
    });
    const remoteEpA = makeEpisode({
      id: 'ep_a_rem',
      podcastId: 'pod_a',
      guid: 'g1',
      positionMs: 360_000, // newer position on Android phone
      isStarred: true,
      updatedAt: 4000,
      bookmarks: [{ id: 'bm_remote', episodeId: 'ep_a_rem', positionMs: 300_000, note: 'Remote note', createdAt: 3500 }],
    });
    const customPl: Playlist = {
      id: 'pl_custom_remote',
      name: 'Workout',
      icon: 'fitness',
      isSmart: true,
      sortOrder: 'newest_first',
      continuousPlay: true,
      rules: { ...DEFAULT_SMART_RULES, duration: 'under_30m' },
      manualEpisodeIds: [],
      displayOrder: 10,
      createdAt: 3000,
      updatedAt: 3000,
    };

    const remote = buildLocalPearSnapshot({
      deviceId: 'dev_android',
      podcasts: [podA, remotePodB],
      episodes: [remoteEpA],
      playlists: [customPl],
      tombstones: { unsubscribedFeeds: {}, deletedPlaylists: {} },
    });

    const res = mergePearSnapshots(local, remote);
    assert.equal(res.changed, true);
    assert.deepEqual(
      res.feedsToSubscribe.map((f) => f.feedUrl),
      ['https://showb.example/rss']
    );
    assert.equal(res.episodeStatesToApply.length, 1);
    assert.equal(res.episodeStatesToApply[0].positionMs, 360_000);
    assert.equal(res.episodeStatesToApply[0].isStarred, true);
    // Bookmarks from BOTH devices are preserved (CRDT set union)!
    assert.deepEqual(
      res.episodeStatesToApply[0].bookmarks.map((b) => b.id),
      ['bm_local', 'bm_remote']
    );
    assert.deepEqual(
      res.playlistsToUpsert.map((p) => p.id),
      ['pl_custom_remote']
    );

    // Bookmark deletion tombstones & unplay propagation work cleanly across devices
    const localUnplayed = buildLocalPearSnapshot({
      deviceId: 'dev_ios',
      podcasts: [podA],
      episodes: [
        makeEpisode({
          id: 'ep_a',
          podcastId: 'pod_a',
          guid: 'g1',
          isPlayed: false,
          positionMs: 0,
          updatedAt: 5000,
          bookmarks: [],
        }),
      ],
      playlists: [],
      tombstones: {
        unsubscribedFeeds: {},
        deletedPlaylists: {},
        deletedBookmarks: { bm_remote: 5000 },
      },
    });
    assert.equal(Object.keys(localUnplayed.episodes).length, 1);
    const mergeBack = mergePearSnapshots(remote, localUnplayed);
    assert.equal(mergeBack.episodeStatesToApply.length, 1);
    assert.equal(mergeBack.episodeStatesToApply[0].isPlayed, false);
    assert.deepEqual(mergeBack.episodeStatesToApply[0].bookmarks, []);
    assert.equal(mergeBack.mergedTombstones.deletedBookmarks.bm_remote, 5000);
  });
});

describe('Formatters, Security Scopes, HTML Links & Strictly Validated Backup', () => {
  it('safely handles invalid Unicode entities, named HTML entities, durations, speed-adjusted remaining time, and safeDecodeParam', () => {
    assert.equal(formatTimeMs(3661_000), '1:01:01');
    assert.equal(formatDurationCompact(5_400_000), '1h 30m');
    assert.equal(formatRemainingCompact(3_600_000, 0, 2.0), '30m');
    assert.equal(formatRemainingCompact(3_600_000, 120_000, 2.0), '29m left');
    assert.equal(parseDurationToMs('01:02:03'), 3723_000);
    assert.equal(parseDurationToMs('1h 2m 3s'), 3723_000);
    assert.equal(parseDurationToMs('90m'), 5400_000);

    // Invalid code point must NOT throw RangeError — replaces with U+FFFD per HTML5 spec
    assert.equal(
      stripHtmlToText('Safe &#1114112; &#x110000; &mdash; &rsquo;ok'),
      'Safe \uFFFD \uFFFD — ’ok'
    );

    // Malformed percent encoding must NOT throw URIError
    assert.equal(safeDecodeParam('%E0%A4%A'), '%E0%A4%A');
  });

  it('preserves case-sensitive tokens in normalizeFeedUrl, strips embedded credentials, and scopes Basic Auth to HTTPS same-origin', () => {
    assert.equal(
      normalizeFeedUrl('HTTPS://user:pass@Feeds.Example.COM/Path/Feed?Token=AbC123'),
      'https://feeds.example.com/Path/Feed?Token=AbC123'
    );
    const extracted = extractCredentialsFromUrl('https://alice:pw%21@private.example.com/rss');
    assert.equal(extracted.username, 'alice');
    assert.equal(extracted.password, 'pw!');
    assert.equal(extracted.cleanUrl, 'https://private.example.com/rss');

    assert.equal(buildBasicAuthHeader('user', 'pass'), 'Basic dXNlcjpwYXNz');
    // Same HTTPS origin -> allowed
    assert.equal(
      buildScopedBasicAuthHeader(
        'https://private.example.com/media/ep1.mp3',
        'https://private.example.com/feed.xml',
        'user',
        'pass'
      ),
      'Basic dXNlcjpwYXNz'
    );
    // Different host (CDN redirect) -> blocked (no credential leakage!)
    assert.equal(
      buildScopedBasicAuthHeader(
        'https://thirdparty-cdn.example.net/ep1.mp3',
        'https://private.example.com/feed.xml',
        'user',
        'pass'
      ),
      undefined
    );
    // Cleartext HTTP -> blocked
    assert.equal(
      buildScopedBasicAuthHeader(
        'http://private.example.com/ep1.mp3',
        'http://private.example.com/feed.xml',
        'user',
        'pass'
      ),
      undefined
    );
  });

  it('preserves HTML <a href> hyperlinks, strips trailing punctuation, and bounds timestamps by duration', () => {
    const htmlTokens = parseShowNotes(
      '<p>Read <a href="https://docs.pears.com/">Pear Docs</a> at 05:00 (not 99:00)!</p>',
      '',
      600_000 // 10 min episode
    ).blocks.flatMap((block) => block.segments);
    const link = htmlTokens.find((t) => t.type === 'url');
    assert.equal(link?.value, 'Pear Docs');
    assert.equal(link?.href, 'https://docs.pears.com/');
    const ts = htmlTokens.filter((t) => t.type === 'timestamp');
    assert.equal(ts.length, 1);
    assert.equal(ts[0].ms, 300_000);

    // Balanced parentheses in Wikipedia-style URLs
    const plain = tokenizeShowNotes('See (https://en.wikipedia.org/wiki/Podcast_(audio)).');
    assert.equal(
      plain.find((t) => t.type === 'url')?.value,
      'https://en.wikipedia.org/wiki/Podcast_(audio)'
    );
  });

  it('serializes backups cleanly and rejects malformed backup payloads before mutation', () => {
    const json = serializePineBackup(
      DEFAULT_GLOBAL_SETTINGS,
      [makePodcast()],
      [],
      createBuiltInPlaylists()
    );
    const restored = parsePineBackup(json);
    assert.equal(restored.schemaVersion, 1);
    assert.equal(restored.podcasts.length, 1);
    assert.ok(restored.playlists.length >= 6);

    assert.throws(() => parsePineBackup('{"schemaVersion": 999}'));
    assert.throws(() => parsePineBackup('{"schemaVersion": 1, "podcasts": "bad"}'));
  });

  it('allows Wi-Fi, VPN/UNKNOWN, and cellular (when Wi-Fi Only disabled) while blocking offline and cellular-only under Wi-Fi Only', () => {
    // Wi-Fi with VPN / Private Relay reports UNKNOWN on iOS NWPathMonitor -> MUST allow!
    assert.equal(
      evaluateNetworkDownloadPolicy({ isConnected: true, type: 'UNKNOWN' }, true).allowed,
      true
    );
    assert.equal(
      evaluateNetworkDownloadPolicy({ isConnected: true, type: 'VPN' }, true).allowed,
      true
    );
    assert.equal(
      evaluateNetworkDownloadPolicy({ isConnected: true, type: 'WIFI' }, true).allowed,
      true
    );
    // Cellular blocked ONLY when wifiOnly === true
    const celBlocked = evaluateNetworkDownloadPolicy(
      { isConnected: true, type: 'CELLULAR' },
      true
    );
    assert.equal(celBlocked.allowed, false);
    assert.equal(celBlocked.wifiBlocked, true);
    assert.equal(
      getNetworkDownloadBlockKind({ isConnected: true, type: 'CELLULAR' }, true),
      'wifi_only'
    );
    // Cellular ALLOWED when wifiOnly === false!
    assert.equal(
      evaluateNetworkDownloadPolicy({ isConnected: true, type: 'CELLULAR' }, false).allowed,
      true
    );
    // Strictly offline blocked either way (including isInternetReachable === false)
    const offline = evaluateNetworkDownloadPolicy(
      { isConnected: false, type: 'NONE' },
      false
    );
    assert.equal(offline.allowed, false);
    assert.equal(offline.offline, true);
    const unreachable = evaluateNetworkDownloadPolicy(
      { isConnected: true, isInternetReachable: false, type: 'WIFI' },
      false
    );
    assert.equal(unreachable.allowed, false);
    assert.equal(unreachable.offline, true);
    assert.equal(
      evaluateNetworkStreamPolicy({ isConnected: true, type: 'CELLULAR' }, true).allowed,
      false
    );
    assert.equal(
      evaluateNetworkStreamPolicy({ isConnected: true, type: 'UNKNOWN' }, true).allowed,
      true
    );
  });

  it('maps Downcast -3..+3 volume adjustment with true unity at 0 and formats Downcast fractional speeds', () => {
    assert.equal(volumeFromAdjustment(-3), 0.4);
    assert.equal(volumeFromAdjustment(-2), 0.6);
    assert.equal(volumeFromAdjustment(-1), 0.8);
    assert.equal(volumeFromAdjustment(0), 1.0);
    assert.equal(volumeFromAdjustment(3), 1.0);
    assert.equal(volumeFromAdjustment(-99), 0.4);
    assert.equal(volumeFromAdjustment(99), 1.0);

    assert.equal(formatSpeedFraction(1.0), '1X');
    assert.equal(formatSpeedFraction(1.25), '1¼X');
    assert.equal(formatSpeedFraction(1.5), '1½X');
    assert.equal(formatSpeedFraction(1.75), '1¾X');
    assert.equal(formatSpeedFraction(0.75), '¾X');
    assert.equal(formatSpeedFraction(2.0), '2X');
  });
});

// ── Smart Speed (silenceTrimmer) ────────────────────────────────────────────

const SMART_SPEED_LEVELS: readonly SmartSpeedLevel[] = ['gentle', 'balanced', 'strong'];
/** The iOS meter polls the tap every 50 ms. */
const METER_FRAME_MS = 50;
const NORMAL_SPEECH_DB = -20;
const NORMAL_ROOM_TONE_DB = -60;
const NO_OP_DECISION: SilenceSampleDecision = {
  nextRate: null,
  seekForwardSec: 0,
  isTrimming: false,
  savedDeltaMs: 0,
};

function dbToRms(db: number): number {
  return Math.pow(10, db / 20);
}

/** Feeds RMS frames to an enabled trimmer at base rate 1.0 on its own clock. */
class SmartSpeedFeed {
  nowMs = 0;
  readonly trimmer = new SilenceTrimmer();

  constructor(level: SmartSpeedLevel = 'gentle') {
    this.trimmer.setEnabled(true);
    this.trimmer.setLevel(level);
    this.trimmer.setBaseRate(1.0);
  }

  frame(db: number, stepMs = METER_FRAME_MS): SilenceSampleDecision {
    const out = this.trimmer.processRms(dbToRms(db), this.nowMs);
    this.nowMs += stepMs;
    return out;
  }

  run(db: number, durationMs: number, stepMs = METER_FRAME_MS): SilenceSampleDecision[] {
    const out: SilenceSampleDecision[] = [];
    for (let t = 0; t < durationMs; t += stepMs) out.push(this.frame(db, stepMs));
    return out;
  }

  threshold(): number {
    return this.trimmer.debugState().thresholdDb;
  }
}

function lastOf(decisions: SilenceSampleDecision[]): SilenceSampleDecision {
  return decisions[decisions.length - 1];
}

describe('Smart Speed (silenceTrimmer)', () => {
  it('measures the loudest channel, ignores empty buffers and boosts by preset', () => {
    assert.equal(computePcmRms([]), null);
    assert.equal(computePcmRms([{ frames: [] }]), null);
    const pannedStereoRms = computePcmRms([
      { frames: [0, 0, 0, 0, 0, 0, 0, 0] },
      { frames: [0.12, -0.12, 0.14, -0.14, 0.12, -0.12, 0.14, -0.14] },
    ]);
    assert.ok(pannedStereoRms !== null && pannedStereoRms > 0.1);

    assert.equal(computeTrimBoostRate(1.0, 'gentle'), 1.6);
    assert.equal(computeTrimBoostRate(1.0, 'balanced'), 1.8);
    assert.equal(computeTrimBoostRate(1.0, 'strong'), 2.0);
  });

  it('trims a normal master (speech -20, room tone -60) with unbiased half-frame onset credit', () => {
    for (const level of SMART_SPEED_LEVELS) {
      const feed = new SmartSpeedFeed(level);
      const { minSilenceHoldMs } = SMART_SPEED_PROFILES[level];
      const boost = computeTrimBoostRate(1.0, level);
      // Frame 0 receives half-frame onset credit (25 ms at 50 ms polling); subsequent frames add 50 ms.
      const firstTrimIndex = Math.max(
        1,
        Math.ceil((minSilenceHoldMs - METER_FRAME_MS * 0.5) / METER_FRAME_MS)
      );
      for (let cycle = 0; cycle < 3; cycle++) {
        const speech = feed.run(NORMAL_SPEECH_DB, 3000);
        assert.ok(speech.every((d) => !d.isTrimming), `${level}: speech is never trimmed`);
        assert.equal(speech[0].nextRate, cycle === 0 ? null : 1.0, `${level}: speech wakes at once`);

        const pause = feed.run(NORMAL_ROOM_TONE_DB, 2000);
        pause.forEach((d, i) => {
          assert.equal(d.isTrimming, i >= firstTrimIndex, `${level}: pause frame ${i}`);
          assert.equal(d.nextRate, i === firstTrimIndex ? boost : null);
          const expectedSavedMs = i > firstTrimIndex ? METER_FRAME_MS * (boost - 1) : 0;
          assert.ok(Math.abs(d.savedDeltaMs - expectedSavedMs) < 1e-9);
        });
      }
    }
  });

  it('wakes on the first frame above the threshold, even a soft onset 2 dB above it', () => {
    const feed = new SmartSpeedFeed('gentle');
    feed.run(NORMAL_SPEECH_DB, 2000);
    assert.equal(lastOf(feed.run(NORMAL_ROOM_TONE_DB, 1500)).isTrimming, true);

    assert.equal(feed.frame(feed.threshold()).isTrimming, true, 'a frame at the threshold is silence');
    const thresholdDb = feed.threshold();
    // The old rule woke only 6 dB above the enter level (-39 dBFS on Gentle).
    assert.ok(thresholdDb + 2 < SMART_SPEED_PROFILES.gentle.enterDb + 6);
    const onset = feed.frame(thresholdDb + 2);
    assert.equal(onset.isTrimming, false);
    assert.equal(onset.nextRate, 1.0);
  });

  it('moves the threshold with the room tone, within the preset ceiling (NAT-23)', () => {
    const feed = new SmartSpeedFeed('gentle');
    const { enterDb, floorMarginDb } = SMART_SPEED_PROFILES.gentle;
    feed.run(-70, 10_000);
    assert.ok(Math.abs(feed.threshold() - (-70 + floorMarginDb)) < 0.1, `got ${feed.threshold()}`);

    const RAMP_MS = 40_000;
    let previousDb = feed.threshold();
    for (let t = 0; t < RAMP_MS; t += METER_FRAME_MS) {
      feed.frame(-70 + (20 * t) / RAMP_MS);
      const thresholdDb = feed.threshold();
      assert.ok(thresholdDb >= previousDb - 1e-9, `threshold fell at ramp t=${t}`);
      assert.ok(thresholdDb <= enterDb);
      previousDb = thresholdDb;
    }
    feed.run(-50, 20_000);
    assert.equal(feed.threshold(), enterDb);
  });

  it('on a quiet master (speech -32) a soft -50 dBFS fricative wakes the trimmer and -52 room tone is kept', () => {
    const feed = new SmartSpeedFeed('gentle');
    for (let cycle = 0; cycle < 20; cycle++) {
      feed.run(-32, 1500);
      feed.run(-62, 1500);
    }
    assert.ok(feed.threshold() < -52, `got ${feed.threshold()}`);

    feed.run(-32, 1000);
    assert.equal(lastOf(feed.run(-62, 1000)).isTrimming, true);
    const fricative = feed.run(-50, 120, 20);
    assert.equal(fricative[0].isTrimming, false);
    assert.equal(fricative[0].nextRate, 1.0);
    assert.ok(fricative.every((d) => !d.isTrimming));

    feed.run(-32, 1000);
    const roomTone = feed.run(-52, 3000);
    assert.ok(roomTone.every((d) => !d.isTrimming), 'room tone 20 dB under quiet speech is kept');
  });

  it('in a noisy room (floor -48) never trims -40 dBFS speech and keeps the threshold under the ceiling', () => {
    for (const level of SMART_SPEED_LEVELS) {
      const feed = new SmartSpeedFeed(level);
      const { enterDb } = SMART_SPEED_PROFILES[level];
      let trimmedNoise = false;
      for (let cycle = 0; cycle < 15; cycle++) {
        feed.run(NORMAL_SPEECH_DB, 1000);
        for (const d of feed.run(-48, 2000)) {
          trimmedNoise ||= d.isTrimming;
          assert.ok(feed.threshold() <= enterDb, `${level}: threshold above ceiling`);
        }
        const softSpeech = feed.run(-40, 1000);
        assert.ok(softSpeech.every((d) => !d.isTrimming), `${level}: -40 dBFS speech trimmed`);
      }
      assert.ok(trimmedNoise, `${level}: the noise between phrases is still trimmed`);
    }
  });

  it('learns a room tone above its starting floor instead of locking out', () => {
    const feed = new SmartSpeedFeed('gentle');
    feed.run(NORMAL_SPEECH_DB, 1000);
    const unknownTone = feed.run(-50, 3000);
    assert.ok(unknownTone.every((d) => !d.isTrimming), 'unlearned -50 room tone is kept at first');

    let learnedTone: SilenceSampleDecision[] = [];
    for (let cycle = 0; cycle < 10; cycle++) {
      feed.run(NORMAL_SPEECH_DB, 1000);
      learnedTone = feed.run(-50, 3000);
    }
    assert.equal(feed.threshold(), SMART_SPEED_PROFILES.gentle.enterDb);
    assert.equal(lastOf(learnedTone).isTrimming, true);
  });

  it('keeps a 300 ms breath inside speech at the base rate', () => {
    for (const breathDb of [-45, -60]) {
      const feed = new SmartSpeedFeed('gentle');
      const decisions = [
        ...feed.run(NORMAL_SPEECH_DB, 2000),
        ...feed.run(breathDb, 300),
        ...feed.run(NORMAL_SPEECH_DB, 1000),
      ];
      assert.ok(decisions.every((d) => !d.isTrimming && d.nextRate === null), `breath ${breathDb}`);
    }
  });

  it('waits out the wake cooldown before it trims again', () => {
    const feed = new SmartSpeedFeed('gentle');
    const { wakeCooldownMs, minSilenceHoldMs } = SMART_SPEED_PROFILES.gentle;
    feed.run(NORMAL_SPEECH_DB, 2000);
    assert.equal(lastOf(feed.run(NORMAL_ROOM_TONE_DB, 1000)).isTrimming, true);
    const wakeAtMs = feed.nowMs;
    assert.equal(feed.frame(NORMAL_SPEECH_DB).nextRate, 1.0);

    let firstTrimAtMs: number | null = null;
    while (firstTrimAtMs === null && feed.nowMs < wakeAtMs + 5000) {
      const atMs = feed.nowMs;
      if (feed.frame(NORMAL_ROOM_TONE_DB).isTrimming) firstTrimAtMs = atMs;
    }
    assert.equal(firstTrimAtMs, wakeAtMs + wakeCooldownMs + minSilenceHoldMs);
  });

  it('keeps learned levels through a pause and forgets them for a new episode', () => {
    const feed = new SmartSpeedFeed('gentle');
    const initial = feed.trimmer.debugState();
    assert.deepEqual(initial, { floorDb: -60, speechDb: -20, thresholdDb: -54 });
    for (let cycle = 0; cycle < 10; cycle++) {
      feed.run(-30, 1000);
      feed.run(-48, 2000);
    }
    feed.run(-30, 1000);
    assert.equal(lastOf(feed.run(-70, 1000)).isTrimming, true);
    const learned = feed.trimmer.debugState();
    assert.notDeepEqual(learned, initial);

    // Pause, seek and rate changes call reset(): end the boost, keep the levels.
    assert.deepEqual(feed.trimmer.reset(), { restoreRate: 1.0 });
    assert.equal(feed.trimmer.getIsTrimming(), false);
    assert.deepEqual(feed.trimmer.debugState(), learned);
    // The first frame after a pause has no elapsed time, so the paused gap teaches nothing.
    feed.nowMs += 60_000;
    feed.frame(-70);
    assert.deepEqual(feed.trimmer.debugState(), learned);

    assert.deepEqual(feed.trimmer.resetForNewEpisode(), { restoreRate: null });
    assert.deepEqual(feed.trimmer.debugState(), initial);
  });

  it('returns the no-op decision when disabled or given no finite level', () => {
    const disabled = new SilenceTrimmer();
    assert.deepEqual(disabled.processRms(0.001, 0), NO_OP_DECISION);
    assert.deepEqual(disabled.processRms(0.2, 100), NO_OP_DECISION);

    const feed = new SmartSpeedFeed('gentle');
    feed.run(NORMAL_SPEECH_DB, 500);
    const before = feed.trimmer.debugState();
    const invalid = [null, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
    for (const rms of invalid) {
      assert.deepEqual(feed.trimmer.processRms(rms, feed.nowMs), NO_OP_DECISION);
    }
    assert.deepEqual(feed.trimmer.debugState(), before);
  });

  it('counts the boosted time of one trim, the wake frame included', () => {
    const feed = new SmartSpeedFeed('gentle');
    const { minSilenceHoldMs } = SMART_SPEED_PROFILES.gentle;
    const boost = computeTrimBoostRate(1.0, 'gentle');
    const PAUSE_MS = 2000;
    feed.run(NORMAL_SPEECH_DB, 2000);
    const pause = feed.run(NORMAL_ROOM_TONE_DB, PAUSE_MS);
    const wake = feed.frame(NORMAL_SPEECH_DB);
    assert.equal(wake.nextRate, 1.0);
    assert.ok(Math.abs(wake.savedDeltaMs - METER_FRAME_MS * (boost - 1)) < 1e-9);

    // Boosted from the first trimmed frame up to the wake frame.
    const firstTrimIndex = Math.max(
      1,
      Math.ceil((minSilenceHoldMs - METER_FRAME_MS * 0.5) / METER_FRAME_MS)
    );
    const trimStartMs = firstTrimIndex * METER_FRAME_MS;
    const savedMs = [...pause, wake].reduce((sum, d) => sum + d.savedDeltaMs, 0);
    assert.ok(Math.abs(savedMs - (PAUSE_MS - trimStartMs) * (boost - 1)) < 1e-9, `got ${savedMs}`);
  });

  it('learns nothing from digital silence but still trims it', () => {
    const feed = new SmartSpeedFeed('gentle');
    feed.run(NORMAL_SPEECH_DB, 3000);
    feed.run(NORMAL_ROOM_TONE_DB, 2000);
    feed.run(NORMAL_SPEECH_DB, 3000);
    const learned = feed.trimmer.debugState();

    const digitalSilence = feed.run(-Infinity, 3000); // RMS 0, as an inserted ad gap or a gate
    assert.equal(lastOf(digitalSilence).isTrimming, true);
    assert.deepEqual(feed.trimmer.debugState(), learned);

    feed.run(NORMAL_SPEECH_DB, 3000);
    const pause = feed.run(NORMAL_ROOM_TONE_DB, 2000);
    assert.ok(Math.abs(feed.trimmer.debugState().floorDb - NORMAL_ROOM_TONE_DB) < 1);
    assert.equal(lastOf(pause).isTrimming, true, 'trimming resumes in the first pause');
  });

  it('caps a boost at 4 s and starts none until speech, through seeks (broken meter)', () => {
    const maxBoostMs = 4000; // MAX_BOOST_MS
    const boost = computeTrimBoostRate(1.0, 'gentle');
    const feed = new SmartSpeedFeed('gentle');
    feed.run(NORMAL_SPEECH_DB, 2000);
    // A broken meter sends hiss under the threshold while speech plays.
    let boostAtMs: number | null = null;
    let wake: SilenceSampleDecision | null = null;
    let wakeAtMs: number | null = null;
    while (wake === null && feed.nowMs < 20_000) {
      const atMs = feed.nowMs;
      const d = feed.frame(NORMAL_ROOM_TONE_DB);
      if (d.isTrimming && boostAtMs === null) boostAtMs = atMs;
      if (boostAtMs !== null && !d.isTrimming) [wake, wakeAtMs] = [d, atMs];
    }
    assert.ok(boostAtMs !== null && wakeAtMs !== null);
    assert.equal(wakeAtMs, boostAtMs + maxBoostMs);
    assert.equal(wake?.nextRate, 1.0);
    assert.ok(Math.abs((wake?.savedDeltaMs ?? 0) - METER_FRAME_MS * (boost - 1)) < 1e-9);
    assert.ok(feed.run(NORMAL_ROOM_TONE_DB, 10_000).every((d) => !d.isTrimming), 'no new boost');
    for (const restart of [() => feed.trimmer.reset(), () => feed.trimmer.resetForSeek()]) {
      restart();
      assert.ok(feed.run(NORMAL_ROOM_TONE_DB, 3000).every((d) => !d.isTrimming), 'still capped');
    }

    // A level above the threshold proves the meter hears speech: pauses trim again.
    feed.frame(NORMAL_SPEECH_DB);
    assert.equal(lastOf(feed.run(-Infinity, 2000)).isTrimming, true, 'exact zeros are silence');
    feed.run(NORMAL_ROOM_TONE_DB, 6000); // capped again
    assert.ok(feed.run(NORMAL_ROOM_TONE_DB, 2000).every((d) => !d.isTrimming));
    feed.trimmer.resetForNewEpisode(); // only a new episode clears the flag without speech
    assert.equal(lastOf(feed.run(NORMAL_ROOM_TONE_DB, 1000)).isTrimming, true);
  });

  it('ends a lost boost at the 4 s cap even with fresh levels', () => {
    const maxBoostMs = 4000; // MAX_BOOST_MS
    const feed = new SmartSpeedFeed('gentle');
    feed.run(NORMAL_SPEECH_DB, 2000);
    let boostAtMs = -1;
    while (boostAtMs < 0) {
      const atMs = feed.nowMs;
      if (feed.frame(NORMAL_ROOM_TONE_DB).isTrimming) boostAtMs = atMs;
    }
    // The meter stops one frame before the cap, and the player drops the boost.
    while (feed.nowMs < boostAtMs + maxBoostMs) feed.frame(NORMAL_ROOM_TONE_DB);
    assert.equal(feed.trimmer.getIsTrimming(), true);
    assert.equal(feed.trimmer.wakeForLostBoost(boostAtMs + maxBoostMs - 1), null, 'fresh levels');
    const wake = feed.trimmer.wakeForLostBoost(boostAtMs + maxBoostMs);
    assert.equal(wake?.nextRate, 1.0);
    // The player already lost the boost, so no phantom saved time is credited.
    assert.equal(wake?.savedDeltaMs, 0);
    assert.equal(feed.trimmer.getIsTrimming(), false);
  });

  it('on Android-like 8-bit frames learns the quantization noise, not the zeros, and stays trimmed', () => {
    const feed = new SmartSpeedFeed('gentle');
    const VISUALIZER_FRAME_MS = 100;
    const QUANTIZATION_NOISE_DB = -66;
    for (let cycle = 0; cycle < 5; cycle++) {
      feed.run(NORMAL_SPEECH_DB, 3000, VISUALIZER_FRAME_MS);
      const pause: SilenceSampleDecision[] = [];
      for (let t = 0; t < 3000; t += 2 * VISUALIZER_FRAME_MS) {
        pause.push(feed.frame(-Infinity, VISUALIZER_FRAME_MS));
        pause.push(feed.frame(QUANTIZATION_NOISE_DB, VISUALIZER_FRAME_MS));
      }
      const firstTrim = pause.findIndex((d) => d.isTrimming);
      assert.ok(firstTrim >= 0, `cycle ${cycle}: the pause trims`);
      assert.ok(pause.slice(firstTrim).every((d) => d.isTrimming), `cycle ${cycle}: noise woke it`);
    }
    assert.ok(Math.abs(feed.trimmer.debugState().floorDb - QUANTIZATION_NOISE_DB) < 1);
  });

  it('ends a silent run on an empty buffer', () => {
    const feed = new SmartSpeedFeed('gentle');
    const { minSilenceHoldMs } = SMART_SPEED_PROFILES.gentle;
    const almostHoldFrames = Math.max(1, Math.ceil((minSilenceHoldMs - METER_FRAME_MS * 0.5) / METER_FRAME_MS));
    feed.run(NORMAL_SPEECH_DB, 2000);
    // One quiet frame short of Gentle's hold.
    assert.ok(feed.run(NORMAL_ROOM_TONE_DB, almostHoldFrames * METER_FRAME_MS).every((d) => !d.isTrimming));
    assert.deepEqual(feed.trimmer.processRms(null, feed.nowMs), NO_OP_DECISION);
    feed.nowMs += METER_FRAME_MS;
    assert.equal(feed.frame(NORMAL_ROOM_TONE_DB).isTrimming, false, 'the hold starts again');
    assert.equal(lastOf(feed.run(NORMAL_ROOM_TONE_DB, almostHoldFrames * METER_FRAME_MS)).isTrimming, true);
  });

  it('ends a silent run on a gap over 500 ms, and counts a jittery gap as 200 ms of hold', () => {
    const feed = new SmartSpeedFeed('gentle');
    const { minSilenceHoldMs } = SMART_SPEED_PROFILES.gentle;
    const holdFramesAfterGap = Math.ceil(minSilenceHoldMs / METER_FRAME_MS);
    feed.run(NORMAL_SPEECH_DB, 2000);
    assert.ok(feed.run(NORMAL_ROOM_TONE_DB, 300).every((d) => !d.isTrimming));
    feed.nowMs += 2000; // meter outage: speech may have played unseen (no frame-0 credit after gap)
    assert.equal(feed.frame(NORMAL_ROOM_TONE_DB).isTrimming, false);
    assert.ok(
      feed.run(NORMAL_ROOM_TONE_DB, (holdFramesAfterGap - 1) * METER_FRAME_MS).every((d) => !d.isTrimming),
      'a full hold again'
    );
    assert.equal(feed.frame(NORMAL_ROOM_TONE_DB).isTrimming, true);

    // Android Visualizer jitter: levels 300 ms apart still trim. Each gap adds only 200 ms
    // (no half-frame onset credit when dtMs > 120 ms), so Gentle's 450 ms hold is met on the
    // fourth level (0, 200, 400, 600 ms).
    const jittery = new SmartSpeedFeed('gentle');
    jittery.run(NORMAL_SPEECH_DB, 2000);
    jittery.nowMs += 300 - METER_FRAME_MS;
    const levels = jittery.run(NORMAL_ROOM_TONE_DB, 1200, 300);
    assert.deepEqual(levels.map((d) => d.isTrimming), [false, false, false, true]);
  });

  it('ends a boost when the meter stops sending levels, empty buffers included, without counting phantom saved time', () => {
    const feed = new SmartSpeedFeed('gentle');
    feed.run(NORMAL_SPEECH_DB, 2000);
    assert.equal(lastOf(feed.run(NORMAL_ROOM_TONE_DB, 1000)).isTrimming, true);
    const lastLevelAtMs = feed.nowMs - METER_FRAME_MS;
    for (let t = 0; t < METER_STALL_MS; t += METER_FRAME_MS) {
      feed.trimmer.processRms(null, feed.nowMs);
      feed.nowMs += METER_FRAME_MS;
    }

    assert.equal(feed.trimmer.wakeForStall(lastLevelAtMs + METER_STALL_MS - 1), null);
    assert.equal(feed.trimmer.wakeForStall(Number.NaN), null);
    const stallWake = feed.trimmer.wakeForStall(lastLevelAtMs + METER_STALL_MS);
    assert.equal(stallWake?.nextRate, 1.0);
    assert.equal(stallWake?.isTrimming, false);
    // While the meter was stalled we cannot prove playback stayed boosted: credit 0 saved ms.
    assert.equal(stallWake?.savedDeltaMs, 0);
    assert.equal(feed.trimmer.getIsTrimming(), false);
    assert.equal(feed.trimmer.wakeForStall(lastLevelAtMs + 5000), null, 'nothing left to end');
  });

  it('credits zero saved time on a long stall wake', () => {
    const feed = new SmartSpeedFeed('gentle');
    feed.run(NORMAL_SPEECH_DB, 2000);
    assert.equal(lastOf(feed.run(NORMAL_ROOM_TONE_DB, 1000)).isTrimming, true);
    const stallWake = feed.trimmer.wakeForStall(feed.nowMs + 60_000);
    assert.equal(stallWake?.savedDeltaMs, 0);
  });

  it('ends a boost on a level after a gap over 500 ms, and a sparse meter never boosts', () => {
    const feed = new SmartSpeedFeed('gentle');
    const boost = computeTrimBoostRate(1.0, 'gentle');
    const frameGapCapMs = 200; // MAX_FRAME_GAP_MS: the most one frame counts as saved
    feed.run(NORMAL_SPEECH_DB, 2000);
    assert.equal(lastOf(feed.run(NORMAL_ROOM_TONE_DB, 1000)).isTrimming, true);

    // Android Visualizer jitter: levels 300 ms apart keep the boost, each counting 200 ms.
    feed.nowMs += 300 - METER_FRAME_MS;
    const jittery = feed.run(NORMAL_ROOM_TONE_DB, 3000, 300);
    assert.ok(jittery.every((d) => d.isTrimming && d.nextRate === null));
    assert.ok(jittery.every((d) => Math.abs(d.savedDeltaMs - frameGapCapMs * (boost - 1)) < 1e-9));

    // One level a second: the first wakes the trimmer with 0 saved ms (gap wake cannot prove boost).
    // Each later gap also ends the silent run, so the boost never comes back.
    feed.nowMs += METER_STALL_MS - 300;
    const wake = feed.frame(NORMAL_ROOM_TONE_DB, METER_STALL_MS);
    assert.equal(wake.nextRate, 1.0);
    assert.equal(wake.isTrimming, false);
    assert.equal(wake.savedDeltaMs, 0);
    const sparse = feed.run(NORMAL_ROOM_TONE_DB, 20_000, METER_STALL_MS);
    assert.ok(sparse.every((d) => !d.isTrimming && d.nextRate === null), 'never boosts again');

    // Empty buffers between two levels do not hide the gap.
    feed.run(NORMAL_SPEECH_DB, 2000);
    assert.equal(lastOf(feed.run(NORMAL_ROOM_TONE_DB, 1000)).isTrimming, true);
    for (let t = 0; t < 600; t += METER_FRAME_MS) {
      feed.trimmer.processRms(null, feed.nowMs);
      feed.nowMs += METER_FRAME_MS;
    }
    assert.equal(feed.frame(NORMAL_ROOM_TONE_DB).nextRate, 1.0);
  });

  it('ends a refused boost on a broken clock without blocking later trims', () => {
    for (const badMs of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const feed = new SmartSpeedFeed('gentle');
      feed.run(NORMAL_SPEECH_DB, 2000);
      assert.equal(lastOf(feed.run(NORMAL_ROOM_TONE_DB, 1000)).isTrimming, true);
      feed.trimmer.boostFailed(badMs);
      assert.equal(feed.trimmer.getIsTrimming(), false);
      feed.frame(NORMAL_SPEECH_DB); // each boost needs speech heard since the previous one
      // +Infinity as the wake time would hold the cooldown for good.
      assert.equal(lastOf(feed.run(NORMAL_ROOM_TONE_DB, 2000)).isTrimming, true, String(badMs));
    }
  });

  it('keeps the post-wake cooldown through reset() and clears it on resetForSeek()', () => {
    const { wakeCooldownMs, minSilenceHoldMs } = SMART_SPEED_PROFILES.gentle;
    for (const seek of [false, true]) {
      const feed = new SmartSpeedFeed('gentle');
      feed.run(NORMAL_SPEECH_DB, 2000);
      assert.equal(lastOf(feed.run(NORMAL_ROOM_TONE_DB, 1000)).isTrimming, true);
      const wakeAtMs = feed.nowMs;
      assert.equal(feed.frame(NORMAL_SPEECH_DB).nextRate, 1.0);
      if (seek) feed.trimmer.resetForSeek();
      else feed.trimmer.reset(); // a rebuffer or a position jump right after the wake
      let trimAtMs: number | null = null;
      while (trimAtMs === null && feed.nowMs < wakeAtMs + 5000) {
        const atMs = feed.nowMs;
        if (feed.frame(NORMAL_ROOM_TONE_DB).isTrimming) trimAtMs = atMs;
      }
      const expectedAtMs = seek
        ? wakeAtMs + METER_FRAME_MS + minSilenceHoldMs
        : wakeAtMs + METER_FRAME_MS + wakeCooldownMs + minSilenceHoldMs;
      assert.equal(trimAtMs, expectedAtMs, seek ? 'seek' : 'reset');
    }
  });

  it('needs a level above the threshold between two boosts (a meter that hears no speech)', () => {
    const wakes: [string, (feed: SmartSpeedFeed) => unknown][] = [
      ['stall', (feed) => feed.trimmer.wakeForStall(feed.nowMs + METER_STALL_MS)],
      ['stale levels', (feed) => feed.trimmer.wakeForLostBoost(feed.nowMs + 600)],
      ['refused boost', (feed) => feed.trimmer.boostFailed(feed.nowMs)],
    ];
    for (const [name, wake] of wakes) {
      const feed = new SmartSpeedFeed('gentle');
      feed.run(NORMAL_SPEECH_DB, 2000);
      assert.equal(lastOf(feed.run(NORMAL_ROOM_TONE_DB, 1000)).isTrimming, true);
      wake(feed);
      assert.equal(feed.trimmer.getIsTrimming(), false, name);
      feed.nowMs += 1500; // the meter recovers, but hears only levels under the threshold
      const after = feed.run(NORMAL_ROOM_TONE_DB, 10_000);
      assert.ok(after.every((d) => !d.isTrimming), `${name}: no second boost`);
    }

    // A healthy meter hears speech between two pauses: both boost.
    const feed = new SmartSpeedFeed('gentle');
    let boosts = 0;
    for (let i = 0; i < 2; i++) {
      feed.run(NORMAL_SPEECH_DB, 2000);
      if (lastOf(feed.run(NORMAL_ROOM_TONE_DB, 1000)).isTrimming) boosts += 1;
    }
    assert.equal(boosts, 2);
  });

  it('undoes a boost the player refused, without saved time, then waits out the cooldown', () => {
    const feed = new SmartSpeedFeed('gentle');
    const { wakeCooldownMs, minSilenceHoldMs } = SMART_SPEED_PROFILES.gentle;
    feed.run(NORMAL_SPEECH_DB, 2000);
    let boostAtMs: number | null = null;
    while (boostAtMs === null && feed.nowMs < 5000) {
      const atMs = feed.nowMs;
      if (feed.frame(NORMAL_ROOM_TONE_DB).nextRate !== null) boostAtMs = atMs;
    }
    assert.ok(boostAtMs !== null);
    feed.trimmer.boostFailed(boostAtMs); // what the controller does when setPlaybackRate throws
    assert.equal(feed.trimmer.getIsTrimming(), false);
    feed.trimmer.boostFailed(feed.nowMs); // nothing left to undo
    feed.frame(NORMAL_SPEECH_DB); // speech within the cooldown allows the next boost

    let retrimAtMs: number | null = null;
    while (retrimAtMs === null && feed.nowMs < boostAtMs + 5000) {
      const atMs = feed.nowMs;
      const d = feed.frame(NORMAL_ROOM_TONE_DB);
      if (d.isTrimming) retrimAtMs = atMs;
      else assert.equal(d.savedDeltaMs, 0, 'no saved time without a boost');
    }
    assert.equal(retrimAtMs, boostAtMs + wakeCooldownMs + minSilenceHoldMs);
  });

  it('treats an unknown or prototype-key level as Gentle', () => {
    assert.equal(normalizeSmartSpeedLevel('balanced'), 'balanced');
    for (const bad of ['constructor', '__proto__', 'toString', 'loud', '', undefined, null, 42]) {
      assert.equal(normalizeSmartSpeedLevel(bad), 'gentle', `level ${String(bad)}`);
    }
    assert.equal(computeTrimBoostRate(1.0, 'constructor' as SmartSpeedLevel), 1.6);
    assert.equal(normalizeBackupSettings({ smartSpeedLevel: '__proto__' }).smartSpeedLevel, 'gentle');
    assert.equal(normalizeBackupSettings({ smartSpeedLevel: 'strong' }).smartSpeedLevel, 'strong');

    for (const bad of ['constructor', '__proto__']) {
      const feed = new SmartSpeedFeed('strong');
      feed.trimmer.setLevel(bad as SmartSpeedLevel);
      assert.equal(feed.trimmer.getLevel(), 'gentle');
      assert.equal(feed.threshold(), -54);
      feed.run(NORMAL_SPEECH_DB, 2000);
      assert.equal(lastOf(feed.run(NORMAL_ROOM_TONE_DB, 1000)).isTrimming, true);
      assert.equal(feed.frame(NORMAL_SPEECH_DB).nextRate, 1.0, 'the boost still ends');
    }
  });

  it('ignores a frame with a non-finite time', () => {
    const feed = new SmartSpeedFeed('gentle');
    feed.run(NORMAL_SPEECH_DB, 2000);
    const before = feed.trimmer.debugState();
    for (const badMs of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const out = feed.trimmer.processRms(dbToRms(NORMAL_ROOM_TONE_DB), badMs);
      assert.deepEqual(out, NO_OP_DECISION);
    }
    assert.deepEqual(feed.trimmer.debugState(), before);
    assert.equal(lastOf(feed.run(NORMAL_ROOM_TONE_DB, 1000)).isTrimming, true);
    assert.equal(feed.frame(NORMAL_SPEECH_DB).nextRate, 1.0);
  });

  it('keeps its levels when learn() gets a non-finite time or level', () => {
    const limits = SMART_SPEED_PROFILES.gentle;
    const threshold = new AdaptiveThreshold();
    const initial = threshold.state(limits);
    threshold.learn(-60, Number.NaN);
    threshold.learn(-70, Number.POSITIVE_INFINITY);
    threshold.learn(Number.NaN, METER_FRAME_MS);
    threshold.learn(Number.POSITIVE_INFINITY, METER_FRAME_MS);
    assert.deepEqual(threshold.state(limits), initial);

    threshold.learn(-70, METER_FRAME_MS);
    assert.ok(threshold.state(limits).floorDb < initial.floorDb, 'a usable frame still teaches');
  });

  it('measures hold and cooldown in media time at >1.0x base speed instead of inflating with baseRate', () => {
    const feed = new SmartSpeedFeed('gentle');
    feed.trimmer.setBaseRate(1.5);
    const { minSilenceHoldMs } = SMART_SPEED_PROFILES.gentle;
    const expectedBoost = computeTrimBoostRate(1.5, 'gentle');
    feed.run(NORMAL_SPEECH_DB, 2000);

    // At 1.5x, each 50 ms wall frame covers 75 ms of podcast audio.
    // Frame 0 gets 37.5 ms onset credit; subsequent frames add 75 ms -> 450 ms reached at frame 6 (300 ms wall).
    const pause = feed.run(NORMAL_ROOM_TONE_DB, 400);
    const firstTrim = pause.findIndex((d) => d.isTrimming);
    assert.equal(firstTrim, 6, `expected trim on frame 6 (300 ms wall = 450 ms media), got ${firstTrim}`);
    assert.equal(pause[firstTrim].nextRate, expectedBoost);
    assert.ok(firstTrim * METER_FRAME_MS < minSilenceHoldMs, 'wall time must be shorter than 1.0x hold');

    // Cooldown drains incrementally in media time without re-scaling earlier intervals on rate change.
    const wakeAtMs = feed.nowMs;
    assert.equal(feed.frame(NORMAL_SPEECH_DB).nextRate, 1.5);
    // Run 300 ms wall at 1.5x (= 450 ms media) to complete the cooldown; then drop to 0.5x.
    // Cooldown must STAY complete instead of retroactively re-extending to 900 ms wall time.
    feed.run(NORMAL_SPEECH_DB, 300);
    feed.trimmer.setBaseRate(0.5);
    // Verify silence starts accumulating right away at 0.5x (450 ms media = 900 ms wall = 18 frames).
    const slowPause = feed.run(NORMAL_ROOM_TONE_DB, 1000);
    const slowFirstTrim = slowPause.findIndex((d) => d.isTrimming);
    assert.equal(slowFirstTrim, 18, `cooldown must not re-extend after rate drop (got frame ${slowFirstTrim})`);

    // Conversely, waking at 1.0x and jumping to 2.0x after 100 ms keeps the remaining 350 ms media cooldown.
    const rateJump = new SmartSpeedFeed('gentle');
    rateJump.run(NORMAL_SPEECH_DB, 2000);
    assert.equal(lastOf(rateJump.run(NORMAL_ROOM_TONE_DB, 1000)).isTrimming, true);
    assert.equal(rateJump.frame(NORMAL_SPEECH_DB).nextRate, 1.0); // 450 ms media cooldown
    rateJump.run(NORMAL_SPEECH_DB, 100); // 100 ms media drained -> 350 ms media remaining
    rateJump.trimmer.setBaseRate(1.5);
    const afterJumpStart = rateJump.nowMs;
    let afterJumpTrimAt: number | null = null;
    while (afterJumpTrimAt === null && rateJump.nowMs < afterJumpStart + 2000) {
      const atMs = rateJump.nowMs;
      if (rateJump.frame(NORMAL_ROOM_TONE_DB).isTrimming) afterJumpTrimAt = atMs;
    }
    // 350 ms remaining at 1.5x = 233.3 ms -> 5 frames (250 ms) to finish cooldown, + 6 frames hold = 11 frames (550 ms).
    assert.ok(
      afterJumpTrimAt !== null && afterJumpTrimAt >= afterJumpStart + 500,
      `expected incremental remaining cooldown after speed increase, got ${afterJumpTrimAt}`
    );
    assert.ok(wakeAtMs >= 0);
  });

  it('requires at least two consecutive silent frames before boosting even with a wide first frame', () => {
    const feed = new SmartSpeedFeed('strong');
    feed.trimmer.setBaseRate(1.5);
    feed.run(NORMAL_SPEECH_DB, 2000);
    // Advance clock BEFORE frame() so this single frame carries a real 120 ms interval (dtMs=120).
    feed.nowMs += 120 - METER_FRAME_MS;
    const single = feed.frame(NORMAL_ROOM_TONE_DB);
    assert.equal(single.isTrimming, false, 'first silent frame must never trigger a boost alone');
    // Reset to verify a 120 ms first frame even at 2.0x cannot trigger without a second silent frame.
    const fast = new SmartSpeedFeed('strong');
    fast.trimmer.setBaseRate(1.75);
    fast.run(NORMAL_SPEECH_DB, 2000);
    fast.nowMs += 120 - METER_FRAME_MS;
    assert.equal(fast.frame(NORMAL_ROOM_TONE_DB).isTrimming, false);
  });

  it('reports when baseRate leaves no boost headroom and emits no phantom trims at 2.0x', () => {
    assert.equal(isSmartSpeedRateCapped(1.0, 'gentle'), false);
    assert.equal(isSmartSpeedRateCapped(1.5, 'gentle'), false);
    assert.equal(isSmartSpeedRateCapped(1.95, 'gentle'), true);
    assert.equal(isSmartSpeedRateCapped(2.0, 'strong'), true);

    const feed = new SmartSpeedFeed('strong');
    feed.trimmer.setBaseRate(2.0);
    feed.run(NORMAL_SPEECH_DB, 1000);
    const pause = feed.run(NORMAL_ROOM_TONE_DB, 2000);
    assert.ok(pause.every((d) => !d.isTrimming && d.savedDeltaMs === 0));
  });

  it('lifts threshold above enterDb on noisy high-SNR podcasts while protecting low-DR audio, music beds, and quiet guests', () => {
    // Noisy Zoom/car recording: speech -14 dBFS, room tone -38 dBFS (24 dB SNR >= 24 dB).
    const noisy = new SmartSpeedFeed('gentle');
    let trimmedNoisy = false;
    for (let cycle = 0; cycle < 15; cycle++) {
      noisy.run(-14, 1500);
      for (const d of noisy.run(-38, 1500)) {
        trimmedNoisy ||= d.isTrimming;
      }
    }
    assert.ok(trimmedNoisy, 'noisy -38 dBFS high-SNR room tone should trim once learned');
    assert.ok(noisy.threshold() > SMART_SPEED_PROFILES.gentle.enterDb);
    assert.ok(noisy.threshold() <= -34, 'noisy ceiling stays strictly capped at -34 dBFS');
    // Speech at -20 dBFS still wakes immediately.
    assert.equal(noisy.frame(-20).isTrimming, false);

    // Regression (Astra #1): alternating -44/-42 dBFS low-dynamic-range audio with NO speech must never boost.
    const lowDr = new SmartSpeedFeed('gentle');
    let lowDrBoosts = 0;
    for (let cycle = 0; cycle < 30; cycle++) {
      for (const d of lowDr.run(-44, 1500)) if (d.nextRate !== null && d.isTrimming) lowDrBoosts += 1;
      for (const d of lowDr.run(-42, 500)) if (d.nextRate !== null && d.isTrimming) lowDrBoosts += 1;
    }
    assert.equal(lowDrBoosts, 0, 'low-dynamic-range -44/-42 noise must not falsely qualify for noisy lift');

    // Regression (DeepSeek #2): speech -14 dBFS over -34 dBFS music bed (20 dB SNR) stays protected on all presets.
    for (const level of SMART_SPEED_LEVELS) {
      const musicBed = new SmartSpeedFeed(level);
      let trimmedMusic = false;
      for (let cycle = 0; cycle < 15; cycle++) {
        musicBed.run(-14, 1500);
        for (const d of musicBed.run(-34, 1500)) {
          trimmedMusic ||= d.isTrimming;
        }
      }
      assert.equal(trimmedMusic, false, `${level}: -34 dBFS music bed (20 dB SNR) must not be trimmed`);
      assert.ok(musicBed.threshold() <= SMART_SPEED_PROFILES[level].enterDb);
    }

    // Regression (GLM #2): loud host (-18), very quiet guest (-43), room tone (-44) must not trim quiet guest.
    const quietGuest = new SmartSpeedFeed('gentle');
    let trimmedGuest = false;
    for (let cycle = 0; cycle < 15; cycle++) {
      quietGuest.run(-18, 1500);
      quietGuest.run(-44, 1500);
      for (const d of quietGuest.run(-43, 1500)) {
        trimmedGuest ||= d.isTrimming;
      }
    }
    assert.equal(trimmedGuest, false, 'quiet -43 dBFS guest must not be trimmed under Gentle');

    // Regression (Astra R2 #2): noisy -40 dBFS room tone preserves monotonic preset strength (Strong >= Balanced >= Gentle).
    const noisyCounts: Record<SmartSpeedLevel, number> = { gentle: 0, balanced: 0, strong: 0 };
    for (const level of SMART_SPEED_LEVELS) {
      const f = new SmartSpeedFeed(level);
      for (let cycle = 0; cycle < 15; cycle++) {
        f.run(-14, 1500);
        for (const d of f.run(-40, 1500)) if (d.isTrimming) noisyCounts[level] += 1;
      }
    }
    assert.ok(noisyCounts.gentle > 0, 'gentle trims -40 noisy pauses');
    assert.ok(noisyCounts.balanced >= noisyCounts.gentle, `balanced (${noisyCounts.balanced}) >= gentle (${noisyCounts.gentle})`);
    assert.ok(noisyCounts.strong >= noisyCounts.balanced, `strong (${noisyCounts.strong}) >= balanced (${noisyCounts.balanced})`);

    // Regression (Astra R2 #3 & R3 #2): -13 speech / -34 background (real 21 dB SNR < 22 dB)
    // must stay protected across both equal-duty and longer speech intervals (3s speech / 1.5s bg).
    for (const speechMs of [1500, 3000]) {
      for (const level of SMART_SPEED_LEVELS) {
        const bed21 = new SmartSpeedFeed(level);
        let trimmed21 = false;
        for (let cycle = 0; cycle < 20; cycle++) {
          bed21.run(-13, speechMs);
          for (const d of bed21.run(-34, 1500)) trimmed21 ||= d.isTrimming;
        }
        assert.equal(trimmed21, false, `${level} (${speechMs}ms speech): -13/-34 (21 dB SNR) must stay protected`);
      }
    }

    // Regression (Astra R3 #3): noisy-room lift expires after sustained unqualified low-DR audio.
    const decaying = new SmartSpeedFeed('gentle');
    for (let cycle = 0; cycle < 15; cycle++) {
      decaying.run(-14, 1500);
      decaying.run(-38, 1500);
    }
    assert.ok(decaying.threshold() > SMART_SPEED_PROFILES.gentle.enterDb);
    let lateTrims = 0;
    for (let cycle = 0; cycle < 20; cycle++) {
      decaying.run(-36, 1500);
      const frames = decaying.run(-40, 1500);
      if (cycle >= 3) {
        for (const d of frames) if (d.isTrimming) lateTrims += 1;
      }
    }
    assert.equal(lateTrims, 0, 'sustained -36/-40 low-DR audio must expire noisy-room lift');
    assert.ok(decaying.threshold() <= SMART_SPEED_PROFILES.gentle.enterDb);

    // Digital silence teaches no level, but it ages the evidence too: quiet speech after it stays.
    const silenced = new SmartSpeedFeed('gentle');
    for (let cycle = 0; cycle < 15; cycle++) {
      silenced.run(-14, 1500);
      silenced.run(-38, 1500);
    }
    assert.ok(silenced.threshold() > SMART_SPEED_PROFILES.gentle.enterDb);
    silenced.run(-90, 8000);
    assert.ok(silenced.threshold() <= SMART_SPEED_PROFILES.gentle.enterDb);
    silenced.run(-36, 1500);
    const quietTrims = silenced.run(-40, 1500).filter((d) => d.isTrimming).length;
    assert.equal(quietTrims, 0, 'quiet speech after a long digital silence must not trim');
  });

  it('never takes a quiet guest for the room tone of a noisy recording', () => {
    // Neon R5 #1: gated pauses are digital silence, so the guest was the only level that taught
    // the floor, and more than half of the guest's speech played boosted.
    const trims = (level: SmartSpeedLevel, turn: [number, number][], guestDb: number) => {
      const feed = new SmartSpeedFeed(level);
      let count = 0;
      for (let cycle = 0; cycle < 40; cycle++) {
        for (const [db, ms] of turn) {
          const boosted = feed.run(db, ms).filter((d) => d.isTrimming).length;
          if (db === guestDb) count += boosted;
        }
      }
      return count;
    };
    for (const level of ['gentle', 'balanced', 'strong'] as const) {
      for (const guestDb of [-34, -36, -37, -38, -40]) {
        const gated: [number, number][] = [[-12, 3000], [-90, 500], [guestDb, 4000]];
        assert.equal(trims(level, gated, guestDb), 0, `${level}: gated guest at ${guestDb}`);
      }
      const handoff: [number, number][] = [[-12, 3000], [-42, 800], [-12, 3000], [-38, 5000], [-42, 800]];
      assert.equal(trims(level, handoff, -38), 0, `${level}: guest right after the host`);
      const shortGaps: [number, number][] = [[-12, 3000], [-90, 100], [-38, 800], [-90, 100], [-36, 800], [-90, 100], [-38, 800]];
      assert.equal(trims(level, shortGaps, -38) + trims(level, shortGaps, -36), 0, `${level}: guest between short gated gaps`);
      const bursts: [number, number][] = [[-14, 3000], [-41, 100], [-38, 1500]];
      assert.ok(trims(level, bursts, -38) > 0, `${level}: a noisy room with short dips still trims`);
      const noisy: [number, number][] = [[-14, 3000], [-38, 1500]];
      assert.ok(trims(level, noisy, -38) > 0, `${level}: a real noisy room still trims`);
    }
  });

  it('one zero level after a meter outage does not mark a recording as gated', () => {
    for (const rate of [1, 1.5]) {
      const feed = new SmartSpeedFeed('gentle');
      feed.trimmer.setBaseRate(rate);
      const cycle = () => { feed.run(-14, 3000); return feed.run(-38, 1500).some((d) => d.isTrimming); };
      for (let i = 0; i < 40; i++) cycle();
      assert.ok(cycle(), 'the noisy room trims');
      feed.nowMs += 1000;
      feed.frame(-90);
      cycle();
      assert.ok(cycle(), `${rate}x: it still trims after one zero level`);
    }
  });

  it('anchors boostFailed timestamp and avoids double-counting cooldown-ending onset credit', () => {
    // Regression (Astra R3 #5): boostFailed 190 ms after last frame must not spend pre-wake gap on cooldown.
    const feed = new SmartSpeedFeed('gentle');
    const { wakeCooldownMs, minSilenceHoldMs } = SMART_SPEED_PROFILES.gentle;
    feed.run(NORMAL_SPEECH_DB, 2000);
    let boostAtMs: number | null = null;
    while (boostAtMs === null && feed.nowMs < 5000) {
      const atMs = feed.nowMs;
      if (feed.frame(NORMAL_ROOM_TONE_DB).nextRate !== null) boostAtMs = atMs;
    }
    assert.ok(boostAtMs !== null);
    const failAtMs = boostAtMs + 190;
    feed.trimmer.boostFailed(failAtMs);
    feed.nowMs = failAtMs + 10;
    feed.frame(NORMAL_SPEECH_DB); // only 10 ms drained from cooldown, not 200 ms
    let retrimAtMs: number | null = null;
    while (retrimAtMs === null && feed.nowMs < failAtMs + 3000) {
      const atMs = feed.nowMs;
      if (feed.frame(NORMAL_ROOM_TONE_DB).isTrimming) retrimAtMs = atMs;
    }
    assert.ok(
      retrimAtMs !== null && retrimAtMs >= failAtMs + wakeCooldownMs + minSilenceHoldMs - METER_FRAME_MS,
      `expected full cooldown + hold after boostFailed, got delta ${retrimAtMs ? retrimAtMs - failAtMs : 'null'}`
    );

    // Regression (Astra R3 #6): Strong at 1.2x with 100 ms frames must not retrim before cooldown + hold (540 ms media = 450 ms wall).
    const trimmer = new SilenceTrimmer();
    trimmer.setEnabled(true);
    trimmer.setLevel('strong');
    trimmer.setBaseRate(1.2);
    let t = 0;
    for (let i = 0; i < 20; i++, t += 100) trimmer.processRms(dbToRms(NORMAL_SPEECH_DB), t);
    while (!trimmer.getIsTrimming() && t < 5000) {
      trimmer.processRms(dbToRms(NORMAL_ROOM_TONE_DB), t);
      t += 100;
    }
    assert.equal(trimmer.getIsTrimming(), true);
    const wakeAt = t;
    assert.equal(trimmer.processRms(dbToRms(NORMAL_SPEECH_DB), t).nextRate, 1.2);
    t += 100;
    let retrimWallMs: number | null = null;
    while (retrimWallMs === null && t < wakeAt + 2000) {
      if (trimmer.processRms(dbToRms(NORMAL_ROOM_TONE_DB), t).isTrimming) retrimWallMs = t - wakeAt;
      t += 100;
    }
    const minMediaMs = SMART_SPEED_PROFILES.strong.wakeCooldownMs + SMART_SPEED_PROFILES.strong.minSilenceHoldMs;
    assert.ok(
      retrimWallMs !== null && retrimWallMs * 1.2 >= minMediaMs,
      `expected retrim media time >= ${minMediaMs}ms, got ${retrimWallMs ? retrimWallMs * 1.2 : 'null'}ms`
    );
  });
});

// ── Top Podcasts chart fixtures ─────────────────────────────────────────────

function chartJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function appleV2ChartBody(ids: string[]) {
  const results = ids.map((id) => ({
    id,
    name: `Apple ${id}`,
    artistName: `Apple Artist ${id}`,
    artworkUrl100: `https://is1-ssl.mzstatic.com/image/thumb/${id}/100x100bb.png`,
    genres: [{ name: 'Comedy' }],
  }));
  return { feed: { results } };
}

function itunesRssChartBody(ids: string[]) {
  const entry = ids.map((id) => ({
    id: { attributes: { 'im:id': id } },
    'im:name': { label: `RSS ${id}` },
    'im:artist': { label: `RSS Artist ${id}` },
    'im:image': [
      { label: `https://is1-ssl.mzstatic.com/image/thumb/${id}/55x55bb.png` },
      { label: `https://is1-ssl.mzstatic.com/image/thumb/${id}/170x170bb.png` },
    ],
    summary: { label: `Summary ${id}` },
    category: { attributes: { label: 'Comedy' } },
  }));
  return { feed: { entry } };
}

function itunesLookupBody(ids: string[]) {
  const results = ids.map((id) => ({
    collectionId: Number(id),
    collectionName: `iTunes ${id}`,
    artistName: `iTunes Artist ${id}`,
    feedUrl: `https://feeds.example.com/${id}.xml`,
    artworkUrl600: `https://is1-ssl.mzstatic.com/image/thumb/${id}/600x600bb.jpg`,
    genres: ['Podcasts', 'Comedy'],
  }));
  return { results };
}

// Show 200 has no artwork in Podcast Index, so Apple's artwork must fill it.
function proxyItunesFeedsBody(ids: string[]) {
  const feeds = ids.map((id) => ({
    id: Number(id) + 9000,
    itunesId: Number(id),
    title: `PI ${id}`,
    url: `https://feeds.example.com/${id}.xml`,
    author: `PI Author ${id}`,
    artwork: id === '200' ? '' : `https://cdn.example.com/${id}.jpg`,
    categories: { 1: 'Comedy' },
    episodeCount: 42,
    medium: 'podcast',
  }));
  return { available: true, feeds, count: feeds.length };
}

const ENV_PODCAST_INDEX_KEYS = ['EXPO_PUBLIC_PODCAST_INDEX_KEY', 'EXPO_PUBLIC_PODCAST_INDEX_SECRET'];

/** Routes every fetch through `route` with no build-time Podcast Index key (proxy path). */
async function withStubbedChartFetch(
  route: (url: string) => Response,
  run: (calls: string[]) => Promise<void>
): Promise<void> {
  const origFetch = globalThis.fetch;
  const savedEnv = ENV_PODCAST_INDEX_KEYS.map((key) => process.env[key]);
  ENV_PODCAST_INDEX_KEYS.forEach((key) => delete process.env[key]);
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    return route(url);
  }) as typeof globalThis.fetch;
  try {
    await run(calls);
  } finally {
    globalThis.fetch = origFetch;
    ENV_PODCAST_INDEX_KEYS.forEach((key, i) => {
      if (savedEnv[i] !== undefined) process.env[key] = savedEnv[i];
    });
  }
}

const APPLE_V2_HOST = 'https://rss.marketingtools.apple.com/';
const ITUNES_LOOKUP = 'https://itunes.apple.com/lookup';
const ITUNES_RSS = 'https://itunes.apple.com/us/rss/toppodcasts/';
const PROXY_BY_ITUNES_ID = '/directory/byitunesid?ids=';
const PROXY_TRENDING = '/directory/trending?';

describe('Podcast Index API Client, Multi-Source Directory, Dual Audio/Video RSS & Cloud Backup', () => {
  it('computes RFC 3174 / FIPS 180-4 SHA-1 vectors and signs Podcast Index API v1.0 headers accurately', () => {
    // Official FIPS 180-4 SHA-1 test vectors
    assert.equal(sha1Hex(''), 'da39a3ee5e6b4b0d3255bfef95601890afd80709');
    assert.equal(sha1Hex('abc'), 'a9993e364706816aba3e25717850c26c9cd0d89d');
    assert.equal(
      sha1Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'),
      '84983e441c3bd26ebaae4aa1f95129e5e54670f1'
    );
    // Multi-byte UTF-8 + emoji surrogate pair verified byte-for-byte against OpenSSL SHA-1
    assert.equal(
      sha1Hex('pine🌲'),
      createHash('sha1').update('pine🌲', 'utf8').digest('hex')
    );
    assert.equal(
      sha1Hex('a'.repeat(1000)),
      createHash('sha1').update('a'.repeat(1000), 'utf8').digest('hex')
    );

    const headers = buildPodcastIndexHeaders(
      { apiKey: 'testKey', apiSecret: 'testSecret' },
      1700000000
    );
    assert.equal(headers['X-Auth-Key'], 'testKey');
    assert.equal(headers['X-Auth-Date'], '1700000000');
    assert.equal(headers.Authorization, sha1Hex('testKeytestSecret1700000000'));
    assert.ok(headers['User-Agent'].includes('SprucePodcastPlayer'));
  });

  it('merges multi-source directory results by normalized feed URL and upgrades Apple artwork resolution', () => {
    assert.equal(
      upgradeArtworkResolution('https://is1-ssl.mzstatic.com/image/thumb/Podcasts/v4/aa/bb/100x100bb.jpg'),
      'https://is1-ssl.mzstatic.com/image/thumb/Podcasts/v4/aa/bb/600x600bb.jpg'
    );
    // Protocol-relative mzstatic thumbnail normalizes scheme AND upgrades resolution
    assert.equal(
      upgradeArtworkResolution('//is1-ssl.mzstatic.com/image/170x170bb.png'),
      'https://is1-ssl.mzstatic.com/image/600x600bb.png'
    );
    // High-res mzstatic artwork (>=600px) is NEVER downgraded
    assert.equal(
      upgradeArtworkResolution('https://is1-ssl.mzstatic.com/image/1400x1400bb.jpg'),
      'https://is1-ssl.mzstatic.com/image/1400x1400bb.jpg'
    );
    assert.equal(
      upgradeArtworkResolution('//cdn.example.com/art.png'),
      'https://cdn.example.com/art.png'
    );
    assert.equal(upgradeArtworkResolution(''), '');

    const primary = [
      {
        id: 'pi_1',
        title: 'Pine Video Live',
        author: '',
        artworkUrl: '',
        feedUrl: 'HTTPS://Feeds.Example.COM/Show.xml',
        genres: ['Technology'],
        hasVideo: true,
        source: 'podcastindex' as const,
      },
    ];
    const secondary = [
      {
        id: 'it_1',
        title: 'Pine Video Live (Apple)',
        author: 'Forest Studios',
        artworkUrl: 'https://is1-ssl.mzstatic.com/image/100x100bb.jpg',
        feedUrl: 'https://feeds.example.com/Show.xml',
        genres: ['Tech'],
        episodeCount: 42,
        source: 'itunes' as const,
      },
      {
        id: 'fyyd_2',
        title: 'Audio Only Show',
        author: 'Host B',
        artworkUrl: 'https://cdn.example.com/b.jpg',
        feedUrl: 'https://feeds.example.com/audio.xml',
        genres: ['News'],
        source: 'fyyd' as const,
      },
    ];

    const merged = mergeDirectoryResults(primary, secondary, 10);
    assert.equal(merged.length, 2);
    // Deduped entry preserves Podcast Index title & video flag while backfilling author & upgraded artwork from Apple!
    assert.equal(merged[0].title, 'Pine Video Live');
    assert.equal(merged[0].author, 'Forest Studios');
    assert.equal(
      merged[0].artworkUrl,
      'https://is1-ssl.mzstatic.com/image/600x600bb.jpg'
    );
    assert.equal(merged[0].hasVideo, true);
    assert.equal(merged[0].episodeCount, 42);
    assert.equal(merged[1].id, 'fyyd_2');
  });

  it('parses podcast:images srcset, media:group thumbnails/video, podcast:alternateEnclosure dual audio/video, and HLS .m3u8 streams', () => {
    const dualFeedXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"
  xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"
  xmlns:podcast="https://podcastindex.org/namespace/1.0"
  xmlns:media="http://search.yahoo.com/mrss/">
  <channel>
    <title>Dual Format Show</title>
    <podcast:images srcset="https://cdn.example.com/cover-400.jpg 400w, https://cdn.example.com/cover-1500.jpg 1500w" />
    <itunes:image href="https://cdn.example.com/fallback.jpg" />
    <item>
      <title>Ep 1: Audio with Alternate HD Video</title>
      <guid>dual-1</guid>
      <enclosure url="https://cdn.example.com/ep1.mp3" length="24000000" type="audio/mpeg" />
      <podcast:alternateEnclosure type="video/mp4" length="180000000" bitrate="2500000">
        <podcast:source uri="https://cdn.example.com/ep1-1080p.mp4" />
      </podcast:alternateEnclosure>
      <podcast:alternateEnclosure type="video/mp4" length="90000000" bitrate="1000000">
        <podcast:source uri="https://cdn.example.com/ep1-720p.mp4" />
      </podcast:alternateEnclosure>
    </item>
    <item>
      <title>Ep 2: Media Group Video + Thumbnail</title>
      <guid>mg-2</guid>
      <media:group>
        <media:content url="https://cdn.example.com/ep2.m4v" type="video/x-m4v" medium="video" duration="1234" />
        <media:thumbnail url="https://cdn.example.com/ep2-sm.jpg" width="320" />
        <media:thumbnail url="https://cdn.example.com/ep2-hd.jpg" width="1280" />
      </media:group>
    </item>
    <item>
      <title>Ep 3: Adaptive HLS Stream</title>
      <guid>hls-3</guid>
      <enclosure url="https://stream.example.com/ep3/master.m3u8?token=abc" type="application/vnd.apple.mpegurl" />
    </item>
  </channel>
</rss>`;

    const parsed = parsePodcastFeedXml(dualFeedXml, 'https://dual.example.com/feed.xml');
    // Highest-width podcast:images srcset wins
    assert.equal(parsed.podcast.artworkUrl, 'https://cdn.example.com/cover-1500.jpg');
    assert.equal(parsed.episodes.length, 3);

    // Ep 1: Primary audio + highest-bitrate alternate video!
    const ep1 = parsed.episodes[0];
    assert.equal(ep1.mediaType, 'audio');
    assert.equal(ep1.mediaUrl, 'https://cdn.example.com/ep1.mp3');
    assert.equal(ep1.alternateMediaType, 'video');
    assert.equal(ep1.alternateMediaUrl, 'https://cdn.example.com/ep1-1080p.mp4');
    assert.equal(ep1.alternateMimeType, 'video/mp4');

    // Ep 2: media:group video + largest media:thumbnail + duration fallback
    const ep2 = parsed.episodes[1];
    assert.equal(ep2.mediaType, 'video');
    assert.equal(ep2.mediaUrl, 'https://cdn.example.com/ep2.m4v');
    assert.equal(ep2.artworkUrl, 'https://cdn.example.com/ep2-hd.jpg');
    assert.equal(ep2.durationMs, 1234000);

    // Ep 3: HLS stream detected as video and flagged by isHlsStreamUrl
    const ep3 = parsed.episodes[2];
    assert.equal(ep3.mediaType, 'video');
    assert.equal(isHlsStreamUrl(ep3.mediaUrl, ep3.mimeType), true);
    assert.equal(isHlsStreamUrl('https://cdn.example.com/video.mp4', 'video/mp4'), false);
    assert.equal(isHlsStreamUrl('https://cdn.example.com/manifest.mpd', ''), true);

    // Cloudinary-style comma URLs inside srcset + multiple media:group blocks + relative Atom enclosure URL
    const commaSrcsetXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0" xmlns:media="http://search.yahoo.com/mrss/">
  <channel>
    <title>Comma Art Show</title>
    <podcast:images srcset="https://res.cloudinary.com/demo/image/upload/w_400,h_400/cover.jpg 400w, https://res.cloudinary.com/demo/image/upload/w_1400,h_1400,c_fill/cover.jpg 1400w" />
    <item>
      <title>Multi Group Ep</title>
      <guid>mg-multi</guid>
      <media:group><media:thumbnail url="https://cdn.example.com/sm.jpg" width="320" /></media:group>
      <media:group><media:content url="https://cdn.example.com/vid.mp4" type="video/mp4" medium="video" /><media:thumbnail url="https://cdn.example.com/hd.jpg" width="1280" /></media:group>
    </item>
  </channel>
</rss>`;
    const commaParsed = parsePodcastFeedXml(commaSrcsetXml, 'https://comma.example.com/feed.xml');
    assert.equal(
      commaParsed.podcast.artworkUrl,
      'https://res.cloudinary.com/demo/image/upload/w_1400,h_1400,c_fill/cover.jpg'
    );
    assert.equal(commaParsed.episodes.length, 1);
    assert.equal(commaParsed.episodes[0].artworkUrl, 'https://cdn.example.com/hd.jpg');
    assert.equal(commaParsed.episodes[0].mediaUrl, 'https://cdn.example.com/vid.mp4');

    const relativeAtomXml = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Relative Atom</title>
  <entry>
    <id>rel-1</id>
    <title>Rel Ep</title>
    <link rel="enclosure" href="/media/ep1.mp3" type="audio/mpeg" />
  </entry>
</feed>`;
    const relAtom = parsePodcastFeedXml(relativeAtomXml, 'https://atom.example.com/feeds/main.xml');
    assert.equal(relAtom.episodes[0].mediaUrl, 'https://atom.example.com/media/ep1.mp3');

    // audio/mp4 with .mp4 extension must stay 'audio', and alternateEnclosure must skip .torrent / magnet: / bittorrent
    const audioMp4AndTorrentXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0">
  <channel>
    <title>Audio MP4 &amp; BitTorrent Filter Show</title>
    <item>
      <title>AAC-in-MP4 Audio Ep</title>
      <guid>aac-mp4-1</guid>
      <enclosure url="https://cdn.example.com/ep1.mp4" length="12000000" type="audio/mp4" />
      <podcast:alternateEnclosure type="video/mp4" length="95000000" bitrate="2000000">
        <podcast:source uri="https://cdn.example.com/ep1.torrent" contentType="application/x-bittorrent" />
        <podcast:source uri="magnet:?xt=urn:btih:abcdef1234567890" contentType="application/x-bittorrent" />
        <podcast:source uri="https://cdn.example.com/ep1-fallback.torrent" />
        <podcast:source uri="https://cdn.example.com/ep1-hls/master.m3u8" contentType="application/vnd.apple.mpegurl" />
      </podcast:alternateEnclosure>
    </item>
  </channel>
</rss>`;
    const mp4Parsed = parsePodcastFeedXml(
      audioMp4AndTorrentXml,
      'https://mp4.example.com/feed.xml'
    );
    assert.equal(mp4Parsed.episodes.length, 1);
    assert.equal(mp4Parsed.episodes[0].mediaType, 'audio');
    assert.equal(mp4Parsed.episodes[0].mimeType, 'audio/mp4');
    assert.equal(
      mp4Parsed.episodes[0].alternateMediaUrl,
      'https://cdn.example.com/ep1-hls/master.m3u8'
    );
    assert.equal(mp4Parsed.episodes[0].alternateMediaType, 'video');
    assert.equal(
      mp4Parsed.episodes[0].alternateMimeType,
      'application/vnd.apple.mpegurl'
    );
  });

  it('flags private feeds with auth settings or query tokens and blocks external artwork lookup', async () => {
    assert.equal(isPrivateFeedUrl('https://feeds.example.com/public.xml'), false);
    assert.equal(
      isPrivateFeedUrl('https://feeds.example.com/public.xml', {
        username: '',
        hasPassword: false,
      }),
      false
    );
    assert.equal(
      isPrivateFeedUrl('https://www.patreon.com/rss/creator?auth=secret_token_xyz'),
      true
    );
    assert.equal(
      isPrivateFeedUrl('https://alice:pw@private.example.com/rss.xml'),
      true
    );
    assert.equal(
      isPrivateFeedUrl('https://private.example.com/rss.xml', { username: 'alice' }),
      true
    );
    assert.equal(
      isPrivateFeedUrl('https://private.example.com/rss.xml', { hasPassword: true }),
      true
    );

    // Defense-in-depth: lookupFreshPodcastArtwork must return null immediately without calling fetch()
    const origFetch = globalThis.fetch;
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      throw new Error('fetch should not be called for private feeds');
    }) as typeof globalThis.fetch;
    try {
      const r1 = await lookupFreshPodcastArtwork(
        'https://www.patreon.com/rss/creator?auth=secret_token_xyz',
        {
          titleHint: 'Private Patron Show',
          podcastIndexCreds: { apiKey: 'k', apiSecret: 's' },
        }
      );
      const r2 = await lookupFreshPodcastArtwork('https://private.example.com/feed.xml', {
        titleHint: 'Password Show',
        podcastIndexCreds: { apiKey: 'k', apiSecret: 's' },
        settings: { hasPassword: true },
      });
      assert.equal(r1, null);
      assert.equal(r2, null);
      assert.equal(fetchCalled, false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('builds the Top Podcasts chart in Apple rank order with Podcast Index data first', () => {
    const entry = (itunesId: string, extra: Partial<AppleChartEntry> = {}): AppleChartEntry => ({
      itunesId,
      ...extra,
    });
    const row = (id: string, feedUrl: string, extra: Partial<DirectoryPodcast> = {}): DirectoryPodcast => ({
      id,
      title: id,
      author: 'Author',
      artworkUrl: 'https://cdn.example.com/a.jpg',
      feedUrl,
      genres: ['Comedy'],
      ...extra,
    });
    const ranking = [
      entry('1', { artworkUrl: 'https://apple.example.com/1.jpg', author: 'Apple One', summary: 'Apple summary' }),
      entry('2'),
      entry('3'),
      entry('4'),
      entry('5'),
      entry('6'),
    ];
    const piById = new Map([
      ['1', row('pi_1', 'https://feeds.example.com/one.xml', { artworkUrl: '', author: '' })],
      ['3', row('pi_3', 'https://feeds.example.com/three.xml')],
      // Same feed as show 1 once normalized: the higher rank keeps it.
      ['5', row('pi_5', 'HTTPS://FEEDS.EXAMPLE.COM/one.xml')],
    ]);
    const itunesById = new Map([
      ['1', row('it_1', 'https://feeds.example.com/itunes-one.xml')],
      ['2', row('it_2', 'https://feeds.example.com/two.xml')],
      ['6', row('it_6', 'https://feeds.example.com/six.xml')],
    ]);

    const chart = buildRankedChart(ranking, piById, itunesById, 10);
    // Apple order kept; PI wins for show 1; iTunes covers 2 and 6; 4 has no feed; 5 duplicates 1
    assert.deepEqual(chart.map((p) => p.id), ['pi_1', 'it_2', 'pi_3', 'it_6']);
    // Empty PI fields fill from show 1's iTunes Lookup row first, then from the chart entry.
    assert.equal(chart[0].artworkUrl, 'https://cdn.example.com/a.jpg');
    assert.equal(chart[0].author, 'Author');
    assert.equal(chart[0].description, 'Apple summary');
    assert.equal(chart[2].artworkUrl, 'https://cdn.example.com/a.jpg', 'PI artwork is kept when present');
    assert.deepEqual(
      buildRankedChart(ranking, piById, itunesById, 2).map((p) => p.id),
      ['pi_1', 'it_2']
    );
    assert.deepEqual(buildRankedChart([], piById, itunesById, 10), []);
  });

  it('fetches Top Podcasts in Apple order with Podcast Index data through the zero-key proxy', async () => {
    const appleOrder = ['300', '100', '200'];
    await withStubbedChartFetch((url) => {
      if (url.startsWith(APPLE_V2_HOST)) return chartJson(appleV2ChartBody(appleOrder));
      if (url.startsWith(ITUNES_LOOKUP)) return chartJson(itunesLookupBody(appleOrder));
      if (url.includes(PROXY_BY_ITUNES_ID)) return chartJson(proxyItunesFeedsBody(['100', '200', '300']));
      return chartJson({}, 404);
    }, async (calls) => {
      const chart = await fetchTopPodcastsChart(undefined, 30, 'us');
      assert.deepEqual(chart.map((p) => p.title), ['PI 300', 'PI 100', 'PI 200']);
      assert.ok(chart.every((p) => p.source === 'podcastindex'));
      assert.equal(chart[0].episodeCount, 42);
      assert.equal(
        chart[2].artworkUrl,
        'https://is1-ssl.mzstatic.com/image/thumb/200/600x600bb.jpg',
        'iTunes Lookup artwork fills the empty PI artwork'
      );
      assert.ok(calls.some((u) => u.startsWith(`${APPLE_V2_HOST}api/v2/us/podcasts/top/30/podcasts.json`)));
      assert.deepEqual(
        calls.filter((u) => u.includes(PROXY_BY_ITUNES_ID)).map((u) => u.split(PROXY_BY_ITUNES_ID)[1]),
        ['300,100,200']
      );
      // Apple answered before the hedge delay, so trending never started.
      assert.equal(calls.some((u) => u.includes(PROXY_TRENDING)), false);
    });
  });

  it('keeps Apple order with iTunes data when the Podcast Index proxy is missing', async () => {
    const appleOrder = ['300', '100', '200'];
    await withStubbedChartFetch((url) => {
      if (url.startsWith(APPLE_V2_HOST)) return chartJson(appleV2ChartBody(appleOrder));
      if (url.startsWith(ITUNES_LOOKUP)) return chartJson(itunesLookupBody(['100', '200', '300']));
      return chartJson({ error: 'NOT_FOUND' }, 404);
    }, async () => {
      const chart = await fetchTopPodcastsChart(undefined, 30, 'us');
      assert.deepEqual(chart.map((p) => p.title), ['iTunes 300', 'iTunes 100', 'iTunes 200']);
      assert.ok(chart.every((p) => p.source === 'itunes'));
      assert.deepEqual(chart[0].genres, ['Comedy']);
    });
  });

  it('falls back to Podcast Index trending, then an empty chart, when Apple charts fail', async () => {
    await withStubbedChartFetch((url) => {
      if (url.includes(PROXY_TRENDING)) {
        return chartJson({
          available: true,
          feeds: [{ id: 1, title: 'Trending One', url: 'https://feeds.example.com/t1.xml' }],
        });
      }
      return chartJson({}, 500);
    }, async (calls) => {
      const chart = await fetchTopPodcastsChart(undefined, 30, 'us', undefined, {
        podcastIndexCategory: 'Comedy',
      });
      assert.deepEqual(chart.map((p) => p.title), ['Trending One']);
      assert.ok(calls.some((u) => u.startsWith(APPLE_V2_HOST)));
      assert.ok(calls.some((u) => u.startsWith(ITUNES_RSS)), 'v2 failure falls back to the RSS chart');
      assert.ok(calls.some((u) => u.includes(`${PROXY_TRENDING}max=30&cat=Comedy`)));
      assert.equal(calls.some((u) => u.includes(PROXY_BY_ITUNES_ID)), false);
    });

    // Starter shows must never pose as the live chart; the Add tab shows an error instead.
    await withStubbedChartFetch(() => chartJson({}, 500), async () => {
      assert.deepEqual(await fetchTopPodcastsChart(undefined, 30, 'us'), []);
    });
  });

  it('reads genre charts from the iTunes RSS genre URL for the chosen region', async () => {
    await withStubbedChartFetch((url) => {
      if (url.includes('/rss/toppodcasts/')) return chartJson(itunesRssChartBody(['200', '100', '200']));
      if (url.startsWith(ITUNES_LOOKUP)) return chartJson(itunesLookupBody(['100', '200']));
      if (url.includes(PROXY_BY_ITUNES_ID)) return chartJson(proxyItunesFeedsBody(['100']));
      return chartJson({}, 404);
    }, async (calls) => {
      const chart = await fetchTopPodcastsChart(1303, 30, 'GB', undefined, {
        genreKey: 'comedy',
        podcastIndexCategory: 'Comedy',
      });
      assert.ok(calls.includes('https://itunes.apple.com/gb/rss/toppodcasts/limit=30/genre=1303/json'));
      assert.equal(calls.some((u) => u.startsWith(APPLE_V2_HOST)), false);
      assert.ok(calls.some((u) => u.startsWith(ITUNES_LOOKUP) && u.includes('country=gb')));
      assert.deepEqual(chart.map((p) => p.title), ['iTunes 200', 'PI 100']);
      assert.equal(chart[0].description, 'Summary 200', 'Apple summary fills the missing description');
    });
  });

  it('parses Podcasting 2.0 <podcast:value> channel and episode blocks end-to-end', () => {
    const v4vXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0">
  <channel>
    <title>V4V Show</title>
    <podcast:value type="lightning" method="keysend" suggested="0.00001">
      <podcast:valueRecipient name="Host" type="lnaddress" address="host@example.com" split="90" />
      <podcast:valueRecipient name="Host Infra" type="lnaddress" address="infra@example.com" split="10" fee="true" />
    </podcast:value>
    <item>
      <title>Guest Episode</title>
      <guid>v4v-ep-1</guid>
      <enclosure url="https://cdn.example.com/ep1.mp3" length="10000" type="audio/mpeg" />
      <podcast:value type="lightning" method="keysend">
        <podcast:valueRecipient name="Host" type="lnaddress" address="host@example.com" split="50" />
        <podcast:valueRecipient name="Guest" type="lnaddress" address="guest@example.com" split="50" />
      </podcast:value>
    </item>
    <item>
      <title>Regular Episode</title>
      <guid>v4v-ep-2</guid>
      <enclosure url="https://cdn.example.com/ep2.mp3" length="10000" type="audio/mpeg" />
    </item>
  </channel>
</rss>`;
    const parsed = parsePodcastFeedXml(v4vXml, 'https://v4v.example.com/feed.xml');
    assert.equal(parsed.podcast.valueBlock?.recipients.length, 2);
    assert.equal(parsed.podcast.valueBlock?.recipients[1].fee, true);
    assert.equal(parsed.episodes[0].valueBlock?.recipients.length, 2);
    assert.equal(parsed.episodes[0].valueBlock?.recipients[1].name, 'Guest');
    assert.equal(parsed.episodes[1].valueBlock, undefined);
  });

  it('builds secret-free Cloud Backup snapshots respecting the 4 toggles and triggers auto-restore only on fresh replacement phones', () => {
    const customSettings = {
      ...DEFAULT_GLOBAL_SETTINGS,
      cloudBackup: {
        settings: { enabled: true, lastBackedUpAt: null, lastRestoredAt: null },
        episodes: { enabled: false, lastBackedUpAt: null, lastRestoredAt: null },
        podcasts: { enabled: true, lastBackedUpAt: null, lastRestoredAt: null },
        playlists: { enabled: true, lastBackedUpAt: null, lastRestoredAt: null },
      },
      pearSync: { ...DEFAULT_GLOBAL_SETTINGS.pearSync, deviceId: 'dev_old', enabled: true, hasSyncKey: true },
      gpodder: { ...DEFAULT_GLOBAL_SETTINGS.gpodder, hasPassword: true },
    };
    const pod = makePodcast({
      id: 'p1',
      feedUrl: 'https://user:secret@example.com/feed.xml',
      settings: { ...DEFAULT_PODCAST_SETTINGS, hasPassword: true },
    });
    const ep = makeEpisode({ id: 'e1', podcastId: 'p1', positionMs: 45_000 });

    const snap = buildCloudBackupSnapshot({
      deviceId: 'dev_old',
      settings: customSettings,
      podcasts: [pod],
      episodes: [ep],
      playlists: createBuiltInPlaylists(),
      nowMs: 1_900_000_000_000,
    });

    const json = serializeCloudBackupSnapshot(snap);
    assert.ok(!json.includes('secret'));
    const parsed = parseCloudBackupSnapshot(json);
    assert.equal(parsed.categories.settings.included, true);
    assert.equal(parsed.categories.episodes.included, false);
    assert.equal(parsed.episodeStates, undefined);
    assert.equal(parsed.podcasts?.length, 1);
    assert.equal(parsed.podcasts?.[0].settings.hasPassword, false);
    assert.equal(parsed.settings?.pearSync.hasSyncKey, false);
    assert.ok(!json.includes('unlockReceipt'));

    // Same device must NOT auto-restore
    assert.equal(
      shouldAutoRestoreCloudBackup({
        snapshot: parsed,
        localDeviceId: 'dev_old',
        localPodcastCount: 0,
        localCustomPlaylistCount: 0,
      }),
      false
    );
    // Replacement phone with empty SQLite MUST auto-restore!
    assert.equal(
      shouldAutoRestoreCloudBackup({
        snapshot: parsed,
        localDeviceId: 'dev_new_phone',
        localPodcastCount: 0,
        localCustomPlaylistCount: 0,
      }),
      true
    );
    // Device that already has shows in SQLite must NOT overwrite
    assert.equal(
      shouldAutoRestoreCloudBackup({
        snapshot: parsed,
        localDeviceId: 'dev_new_phone',
        localPodcastCount: 2,
        localCustomPlaylistCount: 0,
      }),
      false
    );
  });

  it('restores an old cloud snapshot that still carries the retired unlock receipt, ignoring the receipt', () => {
    const legacyReceipt = {
      invoiceId: 'inv_test_12345',
      paidAt: 1_900_000_000_000,
      amountSats: 3150,
      signature: 'a'.repeat(64),
    };
    const freshPhone = { localDeviceId: 'dev_new_phone', localPodcastCount: 0, localCustomPlaylistCount: 0 };
    const current = buildCloudBackupSnapshot({
      deviceId: 'dev_old',
      settings: DEFAULT_GLOBAL_SETTINGS,
      podcasts: [makePodcast({ id: 'p1', feedUrl: 'https://example.com/feed.xml' })],
      episodes: [makeEpisode({ id: 'e1', podcastId: 'p1', positionMs: 45_000 })],
      playlists: createBuiltInPlaylists(),
      notesCreditKey: 'pine_abcdefghijklmnop1234',
      nowMs: 1_900_000_000_000,
    });

    const expected = parseCloudBackupSnapshot(serializeCloudBackupSnapshot(current));
    assert.equal(expected.episodeStates?.length, 1);

    for (const unlockReceipt of [legacyReceipt, 'not-a-receipt']) {
      const legacy = parseCloudBackupSnapshot(JSON.stringify({ ...expected, unlockReceipt }));
      assert.deepEqual(legacy.podcasts, expected.podcasts);
      assert.deepEqual(legacy.episodeStates, expected.episodeStates);
      assert.deepEqual(legacy.playlists, expected.playlists);
      assert.deepEqual(legacy.settings, expected.settings);
      assert.equal(legacy.notesCreditKey, 'pine_abcdefghijklmnop1234');
      assert.equal(shouldAutoRestoreCloudBackup({ snapshot: legacy, ...freshPhone }), true);
    }

    // parseCloudBackupSnapshot normalizes podcasts, fills blank/missing IDs, and drops malformed entries.
    const normalizedSnap = parseCloudBackupSnapshot(
      JSON.stringify({
        ...expected,
        podcasts: [
          { id: '   ', feedUrl: 'https://example.com/feed.xml', title: 'Valid Show' },
          { id: 'broken-no-url', title: 'Missing URL' },
        ],
      })
    );
    assert.equal(normalizedSnap.podcasts?.length, 1);
    assert.ok((normalizedSnap.podcasts?.[0].id ?? '').length > 0);
    assert.notEqual(normalizedSnap.podcasts?.[0].id.trim(), '');
    assert.deepEqual(normalizedSnap.podcasts?.[0].categories, []);

    // A receipt was the only content: nothing is left to restore.
    const receiptOnly = parseCloudBackupSnapshot(
      JSON.stringify({
        schemaVersion: 1,
        app: 'Pine Podcast Player',
        updatedAt: 1_900_000_000_000,
        deviceId: 'dev_old',
        categories: {
          settings: { included: false, backedUpAt: null },
          episodes: { included: false, backedUpAt: null },
          podcasts: { included: false, backedUpAt: null },
          playlists: { included: false, backedUpAt: null },
        },
        unlockReceipt: legacyReceipt,
      })
    );
    assert.equal(shouldAutoRestoreCloudBackup({ snapshot: receiptOnly, ...freshPhone }), false);
  });

  it('computes 2-stage bidirectional Voice Boost & Leveling (loud down, quiet up, silence frozen), brickwall limiting, and per-podcast override', () => {
    const hpf = designHighPassBiquad(48000);
    assert.ok(Number.isFinite(hpf.b0) && hpf.b0 > 0.98 && hpf.b0 < 1.0);
    assert.ok(hpf.b1 < -1.9);

    const presence = designPeakingEqBiquad(48000, 3000, 0.85, 2.5);
    assert.ok(Number.isFinite(presence.b0) && presence.b0 > 1.0);

    // Stage 1 bidirectional AGC:
    // - Loud shouting host (-8 dBFS) gets negative cut gain toward -16 dBFS
    const loudTarget = computeBidirectionalAgcTargetDb(-8);
    assert.ok(loudTarget !== null && loudTarget < -5 && loudTarget >= VOICE_BOOST_SPECS.maxCutDb);
    // - Quiet remote guest (-32 dBFS) gets strong positive lift toward -16 dBFS
    const quietTarget = computeBidirectionalAgcTargetDb(-32);
    assert.ok(quietTarget !== null && quietTarget > 10 && quietTarget <= VOICE_BOOST_SPECS.maxBoostDb);
    // - Room tone / silence (-60 dBFS) returns null (gain frozen so background hiss is NEVER pumped!)
    assert.equal(computeBidirectionalAgcTargetDb(-60), null);
    // - Fast peak protection kicks in above -6 dBFS
    assert.equal(computePeakProtectionDb(-10), 0);
    assert.ok(computePeakProtectionDb(-2) < -2.5);

    // Brickwall limiter preserves normal signal cleanly and strictly bounds extreme peaks below -1 dBFS ceiling
    assert.equal(applySoftLimiter(0.4), 0.4);
    assert.equal(applySoftLimiter(-0.5), -0.5);
    assert.ok(applySoftLimiter(3.5) <= VOICE_BOOST_SPECS.limiterCeilingLinear);
    assert.ok(applySoftLimiter(-3.5) >= -VOICE_BOOST_SPECS.limiterCeilingLinear);

    // Stateful VoiceBoostLeveler levels quiet speakers UP and loud speakers DOWN toward -16 dBFS
    const quietLeveler = new VoiceBoostLeveler();
    let quietRes = quietLeveler.processRms(0.025, 40); // ~ -32 dBFS
    for (let i = 0; i < 60; i++) quietRes = quietLeveler.processRms(0.025, 40);
    assert.ok(quietRes.agcGainDb > 9, `expected quiet speaker lift, got ${quietRes.agcGainDb} dB`);
    assert.ok(
      quietRes.outputDb > -21 && quietRes.outputDb < -14,
      `expected quiet speaker leveled near -16 dBFS, got ${quietRes.outputDb} dBFS`
    );

    // Feeding -60 dBFS silence freezes gain instead of boosting hiss further
    const gainBeforeSilence = quietLeveler.getCurrentGainDb();
    const silenceRes = quietLeveler.processRms(0.001, 40);
    assert.equal(silenceRes.gated, true);
    assert.equal(quietLeveler.getCurrentGainDb(), gainBeforeSilence);

    const loudLeveler = new VoiceBoostLeveler();
    let loudRes = loudLeveler.processRms(0.4, 40); // ~ -8 dBFS
    for (let i = 0; i < 40; i++) loudRes = loudLeveler.processRms(0.4, 40);
    assert.ok(loudRes.agcGainDb < -5, `expected loud speaker cut, got ${loudRes.agcGainDb} dB`);
    assert.ok(
      loudRes.outputDb < -12 && loudRes.outputDb > -19,
      `expected loud speaker leveled near -16 dBFS, got ${loudRes.outputDb} dBFS`
    );
    assert.ok(loudRes.targetLinearGain < 1.0 && loudRes.targetLinearGain >= 0.35);

    // Per-podcast voiceBoost & smartSpeed overrides cleanly beat GlobalSettings
    const globalOn = { ...DEFAULT_GLOBAL_SETTINGS, voiceBoost: true, smartSpeed: true };
    const globalOff = { ...DEFAULT_GLOBAL_SETTINGS, voiceBoost: false, smartSpeed: false };
    const podOff = makePodcast({
      id: 'pod_vb_off',
      settings: { ...DEFAULT_PODCAST_SETTINGS, voiceBoost: false, smartSpeed: false },
    });
    const podOn = makePodcast({
      id: 'pod_vb_on',
      settings: { ...DEFAULT_PODCAST_SETTINGS, voiceBoost: true, smartSpeed: true },
    });
    const podInherit = makePodcast({
      id: 'pod_vb_inh',
      settings: { ...DEFAULT_PODCAST_SETTINGS, voiceBoost: null, smartSpeed: null },
    });
    assert.equal(resolveEffectivePlaybackRules(podOff, globalOn).voiceBoost, false);
    assert.equal(resolveEffectivePlaybackRules(podInherit, globalOn).voiceBoost, true);
    assert.equal(resolveEffectivePlaybackRules(podOff, globalOn).smartSpeed, false);
    assert.equal(resolveEffectivePlaybackRules(podOn, globalOff).smartSpeed, true);
    assert.equal(resolveEffectivePlaybackRules(podInherit, globalOn).smartSpeed, true);
    assert.equal(resolveEffectivePlaybackRules(podInherit, globalOff).smartSpeed, false);

    // Malformed non-boolean smartSpeed values (e.g. string "false") fall back to global instead of truthy coercion
    const podMalformed = makePodcast({
      id: 'pod_ss_bad',
      settings: { ...DEFAULT_PODCAST_SETTINGS, smartSpeed: 'false' as unknown as boolean },
    });
    assert.equal(resolveEffectivePlaybackRules(podMalformed, globalOff).smartSpeed, false);
    assert.equal(resolveEffectivePlaybackRules(podMalformed, globalOn).smartSpeed, true);

    // VoiceBoostLeveler with real Android 100 ms dtMs converges at the same wall-clock speed as 25 ms frames
    const fastCadence = new VoiceBoostLeveler();
    const slowCadence = new VoiceBoostLeveler();
    for (let i = 0; i < 40; i++) fastCadence.processRms(0.025, 25); // 1000 ms total
    for (let i = 0; i < 10; i++) slowCadence.processRms(0.025, 100); // 1000 ms total
    assert.ok(
      Math.abs(fastCadence.getCurrentGainDb() - slowCadence.getCurrentGainDb()) < 1.0,
      `expected 100 ms dtMs convergence to match 25 ms (${fastCadence.getCurrentGainDb()} vs ${slowCadence.getCurrentGainDb()})`
    );
  });

  it('resolves relative <podcast:transcript> URLs in both RSS and Atom feeds and prefers srt/vtt/json', () => {
    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0">
  <channel>
    <title>Transcript Show</title>
    <item>
      <title>Relative Transcript Ep</title>
      <guid>tr-1</guid>
      <enclosure url="https://show.example.com/audio/ep1.mp3" length="1000" type="audio/mpeg" />
      <podcast:transcript url="/transcripts/ep1.txt" type="text/plain" />
      <podcast:transcript url="/transcripts/ep1.vtt" type="text/vtt" />
    </item>
  </channel>
</rss>`;
    const rssParsed = parsePodcastFeedXml(rssXml, 'https://show.example.com/feeds/rss.xml');
    assert.equal(
      rssParsed.episodes[0].transcriptUrl,
      'https://show.example.com/transcripts/ep1.vtt'
    );
    assert.equal(rssParsed.episodes[0].transcriptType, 'text/vtt');

    const atomXml = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:podcast="https://podcastindex.org/namespace/1.0">
  <title>Atom Transcript Show</title>
  <entry>
    <id>atom-tr-1</id>
    <title>Atom Ep</title>
    <link rel="enclosure" href="/audio/ep1.mp3" type="audio/mpeg" />
    <podcast:transcript url="captions/ep1.srt" type="application/srt" />
  </entry>
</feed>`;
    const atomParsed = parsePodcastFeedXml(atomXml, 'https://atom.example.com/shows/feed.xml');
    assert.equal(
      atomParsed.episodes[0].transcriptUrl,
      'https://atom.example.com/shows/captions/ep1.srt'
    );

    // Invalid/non-HTTP preferred transcript is skipped so later valid application/x-subrip wins
    const subripXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0">
  <channel>
    <title>Subrip Show</title>
    <item>
      <title>Subrip Ep</title>
      <guid>subrip-1</guid>
      <enclosure url="https://show.example.com/ep1.mp3" length="1000" type="audio/mpeg" />
      <podcast:transcript url="javascript:alert(1)" type="application/json" />
      <podcast:transcript url="/subs/ep1.txt" type="text/plain" />
      <podcast:transcript url="/subs/ep1.srt" type="application/x-subrip" />
    </item>
  </channel>
</rss>`;
    const subripParsed = parsePodcastFeedXml(subripXml, 'https://show.example.com/feed.xml');
    assert.equal(
      subripParsed.episodes[0].transcriptUrl,
      'https://show.example.com/subs/ep1.srt'
    );
    assert.equal(subripParsed.episodes[0].transcriptType, 'application/x-subrip');
  });

  it('includes optional Pine Notes creditKey in Cloud Backup snapshots and triggers auto-restore on fresh devices', () => {
    const notesKeySnap = buildCloudBackupSnapshot({
      deviceId: 'dev_old',
      settings: {
        ...DEFAULT_GLOBAL_SETTINGS,
        cloudBackup: {
          settings: { enabled: false, lastBackedUpAt: null, lastRestoredAt: null },
          episodes: { enabled: false, lastBackedUpAt: null, lastRestoredAt: null },
          podcasts: { enabled: false, lastBackedUpAt: null, lastRestoredAt: null },
          playlists: { enabled: false, lastBackedUpAt: null, lastRestoredAt: null },
        },
      },
      podcasts: [],
      episodes: [],
      playlists: [],
      notesCreditKey: 'pine_AbCdEf0123456789_-XyZ',
    });
    const parsed = parseCloudBackupSnapshot(serializeCloudBackupSnapshot(notesKeySnap));
    assert.equal(parsed.app, 'Spruce');
    assert.equal(parsed.notesCreditKey, 'pine_AbCdEf0123456789_-XyZ');
    // Legacy 'Pine Podcast Player' cloud backups continue to parse seamlessly
    const legacyParsed = parseCloudBackupSnapshot(
      JSON.stringify({ ...notesKeySnap, app: 'Pine Podcast Player' })
    );
    assert.equal(legacyParsed.notesCreditKey, 'pine_AbCdEf0123456789_-XyZ');
    assert.equal(
      shouldAutoRestoreCloudBackup({
        snapshot: parsed,
        localDeviceId: 'dev_fresh',
        localPodcastCount: 0,
        localCustomPlaylistCount: 0,
      }),
      true
    );
    // Malformed / non-pine credit keys are stripped cleanly
    const badKeySnap = buildCloudBackupSnapshot({
      deviceId: 'dev_old',
      settings: DEFAULT_GLOBAL_SETTINGS,
      podcasts: [],
      episodes: [],
      playlists: [],
      notesCreditKey: 'not_a_valid_key',
    });
    assert.equal(badKeySnap.notesCreditKey, undefined);
  });

  it('resolves all Appearance Base Themes, Accent Tints, and One-Tap Style Combos cleanly', () => {
    assert.equal(BASE_THEME_OPTIONS.length, 6);
    assert.equal(ACCENT_TINT_OPTIONS.length, 9);
    assert.equal(STYLE_COMBO_PRESETS.length, 9);
    assert.equal(DEFAULT_GLOBAL_SETTINGS.theme, 'system');
    assert.equal(DEFAULT_GLOBAL_SETTINGS.accentTint, 'slate');
    assert.equal(getActiveStyleLabel('system', 'slate'), 'Classic Neutral');

    const oledBitcoin = resolveTheme('oled', 'light', 'bitcoin');
    assert.equal(oledBitcoin.isDark, true);
    assert.equal(oledBitcoin.colors.background, '#000000');
    assert.equal(oledBitcoin.accentId, 'bitcoin');
    assert.equal(getActiveStyleLabel('oled', 'bitcoin'), 'Amber Midnight');
    assert.equal(getActiveStyleLabel('dark', 'crimson'), 'Crimson Dark');

    const sepiaWarm = resolveTheme('sepia', 'dark', 'overcast');
    assert.equal(sepiaWarm.isDark, false);
    assert.equal(sepiaWarm.colors.background, '#F8F3E8');
    assert.equal(getActiveStyleLabel('sepia', 'overcast'), 'Warm Sepia');

    const forestPine = resolveTheme('forest', 'light', 'pine');
    assert.equal(forestPine.isDark, true);
    assert.equal(forestPine.colors.background, '#081B12');
    assert.equal(getActiveStyleLabel('forest', 'pine'), 'Spruce Forest');

    // Enforce WCAG AA contrast (>= 4.5:1) for text, muted text, and accents across all palettes
    const relativeLuminance = (hex: string): number => {
      const h = hex.replace('#', '');
      const [r, g, b] = [0, 2, 4].map((i) => {
        const c = parseInt(h.slice(i, i + 2), 16) / 255;
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const contrastRatio = (fg: string, bg: string): number => {
      const l1 = relativeLuminance(fg);
      const l2 = relativeLuminance(bg);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    for (const base of ['light', 'dark', 'oled', 'forest', 'sepia'] as const) {
      for (const opt of ACCENT_TINT_OPTIONS) {
        const resolved = resolveTheme(base, base === 'light' || base === 'sepia' ? 'light' : 'dark', opt.id);
        const c = resolved.colors;
        assert.ok(contrastRatio(c.text, c.surface) >= 7, `${base}/${opt.id} text on surface`);
        assert.ok(contrastRatio(c.text, c.surfaceHighlight) >= 7, `${base}/${opt.id} text on highlight`);
        assert.ok(contrastRatio(c.text, c.artworkPlaceholder) >= 7, `${base}/${opt.id} text on artworkPlaceholder`);
        assert.ok(contrastRatio(c.textSecondary, c.surface) >= 4.5, `${base}/${opt.id} secondary`);
        assert.ok(contrastRatio(c.textSecondary, c.surfaceHighlight) >= 4.5, `${base}/${opt.id} secondary on highlight`);
        assert.ok(contrastRatio(c.textTertiary, c.surface) >= 4.5, `${base}/${opt.id} tertiary`);
        assert.ok(contrastRatio(c.textMuted, c.surface) >= 4.5, `${base}/${opt.id} muted`);
        assert.ok(contrastRatio(c.accent, c.surface) >= 4.5, `${base}/${opt.id} accent on surface`);
        assert.ok(contrastRatio(c.accent, c.accentSubtle) >= 4.5, `${base}/${opt.id} accent on subtle`);
        assert.ok(contrastRatio(c.accentText, c.accent) >= 4.5, `${base}/${opt.id} accentText on accent`);
        assert.ok(contrastRatio(c.badgeText, c.badgeBackground) >= 4.5, `${base}/${opt.id} badge`);
        assert.ok(contrastRatio(c.destructive, c.surface) >= 4.5, `${base}/${opt.id} destructive`);
        assert.ok(contrastRatio(c.destructive, c.destructiveSubtle) >= 4.5, `${base}/${opt.id} destructive on subtle`);
      }
    }

    // Enforce native San Francisco (SF Pro) typography tokens:
    // unset fontFamily (CoreText native SF Pro on iOS) and zero manual negative letterSpacing
    for (const token of Object.values(PINE_TYPOGRAPHY)) {
      const styleObj = token as Record<string, unknown>;
      assert.equal('fontFamily' in styleObj, false);
      if (typeof styleObj.letterSpacing === 'number') {
        assert.ok(styleObj.letterSpacing >= 0);
      }
    }
    assert.equal(PINE_TYPOGRAPHY.screenHeader.fontSize, 17);
    assert.equal(PINE_TYPOGRAPHY.screenHeader.fontWeight, '600');
    assert.equal(PINE_TYPOGRAPHY.sectionHeading.fontSize, 13);
    assert.equal(PINE_TYPOGRAPHY.sectionHeading.fontWeight, '400');
    assert.deepEqual(PINE_TYPOGRAPHY.tabular.fontVariant, ['tabular-nums']);
  });

  it('computes swipe-left-to-delete thresholds, rubber-banding, and episode action eligibility cleanly', () => {
    // Clamping never drags past 0 to the right, passes 1:1 up to actionWidth, and applies smooth resistance past it
    assert.equal(clampSwipeTranslation(40, 88, 220), 0);
    assert.equal(clampSwipeTranslation(-50, 88, 220), -50);
    assert.equal(clampSwipeTranslation(-88, 88, 220), -88);
    const resisted = clampSwipeTranslation(-188, 88, 220);
    assert.ok(resisted < -88 && resisted > -188);
    assert.equal(clampSwipeTranslation(-999, 88, 220), -220);

    // Outcome resolution: small drag closes, half-width opens, full swipe triggers immediate delete
    assert.equal(
      resolveSwipeOutcome({
        currentX: -20,
        velocityX: 0,
        actionWidth: 88,
        allowFullSwipe: true,
      }),
      'closed'
    );
    assert.equal(
      resolveSwipeOutcome({
        currentX: -60,
        velocityX: 0,
        actionWidth: 88,
        allowFullSwipe: true,
      }),
      'open'
    );
    assert.equal(
      resolveSwipeOutcome({
        currentX: -60,
        velocityX: 500, // quick flick right closes
        actionWidth: 88,
        allowFullSwipe: true,
      }),
      'closed'
    );
    assert.equal(
      resolveSwipeOutcome({
        currentX: -190,
        velocityX: 0,
        actionWidth: 88,
        allowFullSwipe: true,
      }),
      'full_trigger'
    );
    // When full swipe is disallowed (e.g. imported files / podcast bulk delete), deep drag stays safely 'open'
    assert.equal(
      resolveSwipeOutcome({
        currentX: -220,
        velocityX: -1200,
        actionWidth: 112,
        allowFullSwipe: false,
      }),
      'open'
    );

    // Episode action eligibility (default 'episode' mode for Unplayed / Smart playlists & Podcast detail)
    const unplayedStream = getEpisodeSwipeActionConfig(
      { downloadStatus: 'not_downloaded', localFileUri: undefined, isPlayed: false },
      { isImportedMedia: false },
      false
    );
    assert.equal(unplayedStream.enabled, true);
    assert.equal(unplayedStream.kind, 'delete_episode');
    assert.equal(unplayedStream.label, 'Delete');
    assert.equal(unplayedStream.allowFullSwipe, true);

    const unplayedDownloaded = getEpisodeSwipeActionConfig(
      { downloadStatus: 'downloaded', localFileUri: 'file:///ep.mp3', isPlayed: false },
      { isImportedMedia: false },
      false
    );
    assert.equal(unplayedDownloaded.enabled, true);
    assert.equal(unplayedDownloaded.kind, 'delete_episode');
    assert.equal(unplayedDownloaded.allowFullSwipe, true);

    const playedStream = getEpisodeSwipeActionConfig(
      { downloadStatus: 'not_downloaded', localFileUri: undefined, isPlayed: true },
      { isImportedMedia: false },
      false
    );
    assert.equal(playedStream.enabled, false);

    const playedDownloaded = getEpisodeSwipeActionConfig(
      { downloadStatus: 'downloaded', localFileUri: 'file:///ep.mp3', isPlayed: true },
      { isImportedMedia: false },
      false
    );
    assert.equal(playedDownloaded.enabled, true);
    assert.equal(playedDownloaded.kind, 'delete');
    assert.equal(playedDownloaded.allowFullSwipe, true);

    // download_only mode (Downloads tab, Offline Storage, Downloaded playlist)
    const dlOnlyNotDl = getEpisodeSwipeActionConfig(
      { downloadStatus: 'not_downloaded', localFileUri: undefined, isPlayed: false },
      { isImportedMedia: false },
      false,
      false,
      'download_only'
    );
    assert.equal(dlOnlyNotDl.enabled, false);

    const dlOnlyDownloaded = getEpisodeSwipeActionConfig(
      { downloadStatus: 'downloaded', localFileUri: 'file:///ep.mp3', isPlayed: false },
      { isImportedMedia: false },
      false,
      false,
      'download_only'
    );
    assert.equal(dlOnlyDownloaded.enabled, true);
    assert.equal(dlOnlyDownloaded.kind, 'delete');

    // manual_playlist & starred modes
    const manualItem = getEpisodeSwipeActionConfig(
      { downloadStatus: 'not_downloaded', localFileUri: undefined, isPlayed: true },
      { isImportedMedia: false },
      false,
      false,
      'manual_playlist'
    );
    assert.equal(manualItem.enabled, true);
    assert.equal(manualItem.kind, 'remove_from_playlist');
    assert.equal(manualItem.label, 'Remove');

    const starredStream = getEpisodeSwipeActionConfig(
      { downloadStatus: 'not_downloaded', localFileUri: undefined, isPlayed: true, isStarred: true },
      { isImportedMedia: false },
      false,
      false,
      'starred'
    );
    assert.equal(starredStream.enabled, true);
    assert.equal(starredStream.kind, 'unstar');
    assert.equal(starredStream.label, 'Unstar');

    const currentPlaying = getEpisodeSwipeActionConfig(
      { downloadStatus: 'downloaded', localFileUri: 'file:///ep.mp3', isPlayed: false },
      { isImportedMedia: false },
      true
    );
    assert.equal(currentPlaying.enabled, true);
    assert.equal(currentPlaying.allowFullSwipe, false);

    const imported = getEpisodeSwipeActionConfig(
      { downloadStatus: 'downloaded', localFileUri: 'file:///imp.mp3', isPlayed: false },
      { isImportedMedia: true },
      false
    );
    assert.equal(imported.enabled, true);
    assert.equal(imported.kind, 'delete_imported');
    assert.equal(imported.allowFullSwipe, false);

    const activeDl = getEpisodeSwipeActionConfig(
      { downloadStatus: 'downloading', localFileUri: undefined, isPlayed: false },
      { isImportedMedia: false },
      false
    );
    assert.equal(activeDl.enabled, true);
    assert.equal(activeDl.kind, 'cancel');
    assert.equal(activeDl.label, 'Cancel');

    // Reorder mode disables swipe cleanly
    const inReorder = getEpisodeSwipeActionConfig(
      { downloadStatus: 'downloaded', localFileUri: 'file:///ep.mp3', isPlayed: false },
      { isImportedMedia: false },
      false,
      true
    );
    assert.equal(inReorder.enabled, false);
  });

  it('validates direct media import URLs, infers titles/types from Content-Disposition & headers, and rejects HTML pages', () => {
    assert.equal(validateDirectMediaUrl('https://cdn.example.com/talk.mp3').valid, true);
    assert.equal(validateDirectMediaUrl('ftp://cdn.example.com/talk.mp3').valid, false);
    assert.equal(validateDirectMediaUrl('https://cdn.example.com/live/master.m3u8').valid, false);

    assert.equal(
      extractFilenameFromContentDisposition('attachment; filename="Lecture_01.m4a"'),
      'Lecture_01.m4a'
    );
    assert.equal(
      extractFilenameFromContentDisposition(
        "attachment; filename*=UTF-8''Keynote%202026%20HD.mp4"
      ),
      'Keynote 2026 HD.mp4'
    );
    // Traversal stripping
    assert.equal(
      extractFilenameFromContentDisposition('attachment; filename="../../etc/evil.mp3"'),
      'evil.mp3'
    );

    // Header validation rejects HTML & HTTP 404, allows audio/mpeg & video/mp4
    assert.equal(
      validateDownloadedMediaHeaders({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        url: 'https://example.com/download/123',
      }).ok,
      false
    );
    assert.equal(
      validateDownloadedMediaHeaders({
        status: 404,
        contentType: 'audio/mpeg',
        url: 'https://example.com/missing.mp3',
      }).ok,
      false
    );
    assert.equal(
      validateDownloadedMediaHeaders({
        status: 200,
        contentType: 'audio/mpeg',
        url: 'https://example.com/download?id=42',
      }).ok,
      true
    );
    // Strict MIME allowlist rejects non-media types (PDF, image, zip) while allowing ogg & octet-stream
    assert.equal(
      validateDownloadedMediaHeaders({
        status: 200,
        contentType: 'application/pdf',
        url: 'https://example.com/doc.pdf',
      }).ok,
      false
    );
    assert.equal(
      validateDownloadedMediaHeaders({
        status: 200,
        contentType: 'image/png',
        url: 'https://example.com/cover.png',
      }).ok,
      false
    );
    assert.equal(
      validateDownloadedMediaHeaders({
        status: 200,
        contentType: 'application/ogg',
        url: 'https://example.com/audio.ogg',
      }).ok,
      true
    );
    assert.equal(
      validateDownloadedMediaHeaders({
        status: 200,
        contentType: 'application/octet-stream',
        url: 'https://example.com/dl?id=43',
      }).ok,
      true
    );

    assert.equal(looksLikeHtmlDocument('  <!DOCTYPE html><html><body>404</body></html>'), true);
    assert.equal(looksLikeHtmlDocument('ID3\x03\x00\x00'), false);

    // Metadata inference: Content-Disposition + audio/mp4 stays audio; custom title wins
    const inferredAudio = inferImportedMediaMetadata({
      url: 'https://example.com/dl?id=99',
      contentDisposition: 'attachment; filename="Deep_Dive_Episode.mp4"',
      contentType: 'audio/mp4',
    });
    assert.equal(inferredAudio.title, 'Deep Dive Episode');
    assert.equal(inferredAudio.mediaType, 'audio');
    assert.equal(inferredAudio.mimeType, 'audio/mp4');

    const inferredVideo = inferImportedMediaMetadata({
      url: 'https://cdn.example.com/videos/demo-clip.mp4?token=abc',
      customTitle: 'My Saved Talk',
      contentType: 'video/mp4',
    });
    assert.equal(inferredVideo.title, 'My Saved Talk');
    assert.equal(inferredVideo.mediaType, 'video');
    assert.equal(inferredVideo.extension, '.mp4');
  });

  it('Smart Skip detects sponsor chapters, transcript sponsor reads, merges AI segments, and prevents undo/rewind loops', () => {
    // 1. Chapter detection: catches Sponsor / Ad Break / Mid-roll, ignores normal chapters
    const chapters = [
      { id: 'c1', startMs: 0, title: 'Introduction' },
      { id: 'c2', startMs: 120_000, title: 'Sponsor: Acme Coffee' },
      { id: 'c3', startMs: 195_000, title: 'Main Interview' },
      { id: 'c4', startMs: 900_000, title: 'Mid-roll Ad Break' },
      { id: 'c5', startMs: 960_000, title: 'Closing Thoughts' },
    ];
    const chAds = detectSponsorChapters(chapters, 1800);
    assert.equal(chAds.length, 2);
    assert.equal(chAds[0].startSec, 120);
    assert.equal(chAds[0].endSec, 195);
    assert.equal(chAds[0].sponsor, 'Acme Coffee');
    assert.equal(chAds[0].source, 'chapter');
    assert.equal(chAds[1].startSec, 900);
    assert.equal(chAds[1].endSec, 960);

    // 2. Transcript detection: explicit sponsor intro -> back to the show, ignores casual single brand mention
    const transcript = [
      { startSec: 10, endSec: 20, text: 'Welcome to the show! Today we discuss Apple and Linux.' },
      { startSec: 200, endSec: 212, text: 'This episode is brought to you by Acme Cloud.' },
      { startSec: 212, endSec: 235, text: 'Fast servers for teams everywhere. Use promo code SPRUCE for 20% off your first month.' },
      { startSec: 235, endSec: 245, text: 'Visit acme dot com slash spruce today.' },
      { startSec: 246, endSec: 254, text: 'And now back to the show!' },
      { startSec: 400, endSec: 412, text: 'I really like using Linear for issue tracking.' },
    ];
    const trAds = detectSponsorTranscriptSegments(transcript, 1800);
    assert.equal(trAds.length, 1);
    assert.equal(trAds[0].startSec, 200);
    assert.equal(trAds[0].endSec, 246);
    assert.equal(trAds[0].sponsor, 'Acme Cloud');
    assert.equal(trAds[0].source, 'transcript');

    // 3. Resolution merges AI + chapters cleanly, drops low-confidence (< 0.75) AI segments, prefers AI source
    const { autoSkip: resolved } = resolveEpisodeAdSegments({
      aiSegments: [
        { startSec: 118, endSec: 196, sponsor: 'Acme Coffee', confidence: 0.96, source: 'ai' },
        { startSec: 500, endSec: 540, sponsor: 'Uncertain Mention', confidence: 0.52, source: 'ai' },
      ],
      chapters,
      transcript,
      durationSec: 1800,
    });
    assert.equal(resolved.length, 2);
    assert.equal(resolved[0].source, 'ai');
    assert.equal(resolved[0].startSec, 118);
    assert.equal(resolved[0].endSec, 196);
    assert.equal(resolved[1].startSec, 900);

    // 4. Auto skip target, Manual active button, and Undo / rewind dismissal loop guard
    const dismissed = new Set<string>();
    const autoHit = findSmartSkipTarget(125, resolved, dismissed);
    assert.ok(autoHit);
    assert.equal(autoHit.key, resolved[0].key);

    // Too close to end (<2s left) does not auto-skip
    assert.equal(findSmartSkipTarget(194.5, resolved, dismissed), null);

    // Manual Smart Skip active button shows inside [startSec, endSec - 1) and hides on exit
    const manualHit = findActiveManualAdSegment(150, resolved);
    assert.ok(manualHit);
    assert.equal(manualHit.key, resolved[0].key);
    assert.equal(findActiveManualAdSegment(195.5, resolved), null);
    assert.equal(findActiveManualAdSegment(300, resolved), null);

    // Manual rewind into segment marks it dismissed so Auto mode never loops
    const rewound = findContainingAdSegment(130, resolved);
    assert.ok(rewound);
    dismissed.add(rewound.key);
    assert.equal(findSmartSkipTarget(131, resolved, dismissed), null);
    // Subsequent un-dismissed ad segment still triggers
    assert.equal(findSmartSkipTarget(905, resolved, dismissed)?.key, resolved[1].key);

    // Compact duration formatting
    assert.equal(formatAdDurationShort(45), '45s');
    assert.equal(formatAdDurationShort(75), '1m 15s');
    assert.equal(formatAdDurationShort(120), '2m');
  });

  it('resolves 3-state Smart Skip mode (auto/manual/off) with per-podcast overrides and legacy boolean fallback', () => {
    const baseGlobal = { ...DEFAULT_GLOBAL_SETTINGS, smartSkipMode: 'auto' as const };
    const podDefault: Podcast = {
      id: 'p_ss_1',
      feedUrl: 'https://example.com/ss1.xml',
      title: 'Show 1',
      author: 'Host',
      description: '',
      artworkUrl: '',
      categories: [],
      explicit: false,
      lastRefreshedAt: 0,
      subscribedAt: 0,
      settings: { ...DEFAULT_PODCAST_SETTINGS },
    };

    // Default global is 'auto'
    const rAuto = resolveEffectivePlaybackRules(podDefault, baseGlobal);
    assert.equal(rAuto.smartSkipMode, 'auto');
    assert.equal(rAuto.smartSkip, true);

    // Global 'manual' inherited by podcast with null override
    const rManual = resolveEffectivePlaybackRules(podDefault, {
      ...baseGlobal,
      smartSkipMode: 'manual',
    });
    assert.equal(rManual.smartSkipMode, 'manual');
    assert.equal(rManual.smartSkip, true);

    // Per-podcast override wins over global
    const podManual: Podcast = {
      ...podDefault,
      settings: { ...DEFAULT_PODCAST_SETTINGS, smartSkipMode: 'manual' },
    };
    assert.equal(resolveEffectivePlaybackRules(podManual, baseGlobal).smartSkipMode, 'manual');

    const podOff: Podcast = {
      ...podDefault,
      settings: { ...DEFAULT_PODCAST_SETTINGS, smartSkipMode: 'off' },
    };
    const rOff = resolveEffectivePlaybackRules(podOff, baseGlobal);
    assert.equal(rOff.smartSkipMode, 'off');
    assert.equal(rOff.smartSkip, false);

    // Legacy boolean backward compatibility
    assert.equal(normalizeSmartSkipMode(undefined, true), 'auto');
    assert.equal(normalizeSmartSkipMode(undefined, false), 'off');
    assert.equal(normalizeSmartSkipMode(null, null), null);
  });

  it('tracks active chapters across boundaries, unsorted/duplicate timestamps, next/prev navigation, and Show Notes timestamps', () => {
    // Empty & invalid positions
    assert.equal(findActiveChapterIndex([], 0), -1);
    assert.equal(findActiveChapterIndex([{ id: 'c0', startMs: 10_000, title: 'Intro' }], -1), -1);
    assert.equal(findActiveChapterIndex([{ id: 'c0', startMs: 10_000, title: 'Intro' }], Number.NaN), -1);

    const chapters = [
      { id: 'c1', startMs: 10_000, title: 'Intro' },
      { id: 'c2', startMs: 60_000, title: 'Topic A' },
      { id: 'c3', startMs: 180_000, title: 'Topic B' },
      { id: 'c4', startMs: 300_000, title: 'Outro' },
    ];

    // Before first chapter
    assert.equal(findActiveChapterIndex(chapters, 0), -1);
    assert.equal(findActiveChapterIndex(chapters, 9_999), -1);

    // Exact boundaries
    assert.equal(findActiveChapterIndex(chapters, 10_000), 0);
    assert.equal(findActiveChapterIndex(chapters, 60_000), 1);
    assert.equal(findActiveChapterIndex(chapters, 180_000), 2);
    assert.equal(findActiveChapterIndex(chapters, 300_000), 3);

    // Mid-chapter & past last chapter
    assert.equal(findActiveChapterIndex(chapters, 59_999), 0);
    assert.equal(findActiveChapterIndex(chapters, 125_500), 1);
    assert.equal(findActiveChapterIndex(chapters, 299_999), 2);
    assert.equal(findActiveChapterIndex(chapters, 999_000), 3);

    // Unsorted chapters + duplicate startMs
    const unsorted = [
      { id: 'u3', startMs: 120_000, title: 'Later' },
      { id: 'u1', startMs: 0, title: 'Start A' },
      { id: 'u2', startMs: 0, title: 'Start B (dup)' },
      { id: 'u4', startMs: 60_000, title: 'Middle' },
    ];
    assert.equal(findActiveChapterIndex(unsorted, 30_000), 2); // latest dup at 0ms
    assert.equal(findActiveChapterIndex(unsorted, 75_000), 3); // Middle (60s)
    assert.equal(findActiveChapterIndex(unsorted, 150_000), 0); // Later (120s)

    const sorted = sortChaptersByStart(unsorted);
    assert.deepEqual(
      sorted.map((c) => c.id),
      ['u1', 'u2', 'u4', 'u3']
    );

    // Next & Previous chapter navigation work cleanly even on unsorted input
    assert.equal(getNextChapter(unsorted, 10_000)?.id, 'u4');
    assert.equal(getNextChapter(unsorted, 75_000)?.id, 'u3');
    assert.equal(getNextChapter(unsorted, 150_000), null);
    assert.equal(getPreviousChapter(unsorted, 61_000)?.id, 'u2'); // <=3s in -> previous chapter
    assert.equal(getPreviousChapter(unsorted, 75_000)?.id, 'u4'); // >3s in -> restart current chapter

    // Show Notes timestamp highlighting
    const noteTimestamps = [0, 45_000, 120_000];
    assert.equal(findActiveTimestampIndex(noteTimestamps, 0), 0);
    assert.equal(findActiveTimestampIndex(noteTimestamps, 44_999), 0);
    assert.equal(findActiveTimestampIndex(noteTimestamps, 45_000), 1);
    assert.equal(findActiveTimestampIndex(noteTimestamps, 200_000), 2);
  });

  it('parses real-world V4V mixed node+lnaddress RSS feeds (This Week in Bitcoin structure) and preserves Podcast Index feed.value through directory merges', () => {
    // Mirrors This Week in Bitcoin (Chris Fisher / Fountain) exact <podcast:value> channel + episode structure
    const twibXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
  <channel>
    <title>This Week in Bitcoin</title>
    <itunes:author>Chris Fisher</itunes:author>
    <podcast:value type="lightning" method="keysend" suggested="0.00005000">
      <podcast:valueRecipient name="Chris" type="node" address="037d284d2d7e6cec7623adbe600450a73b42fb90800989f05a862464b05408df39" split="90" />
      <podcast:valueRecipient name="Jupiter Broadcasting" type="node" address="02d5c1bf8b940dc9cadca86d1b0a3c37fbe39cee4c7e839e33bef9174531d27f52" customKey="696969" customValue="twib" split="8" />
      <podcast:valueRecipient name="Fountain" type="lnaddress" address="boostbot@fountain.fm" split="2" fee="true" />
    </podcast:value>
    <item>
      <title>Episode 100: Mixed V4V Test</title>
      <guid>twib-ep-100</guid>
      <enclosure url="https://feeds.fountain.fm/audio/ep100.mp3" length="50000000" type="audio/mpeg" />
      <podcast:value type="lightning" method="lnaddress">
        <podcast:valueRecipient name="Guest Host" type="lnaddress" address="guest@fountain.fm" split="50" />
        <podcast:valueRecipient name="Chris" type="node" address="037d284d2d7e6cec7623adbe600450a73b42fb90800989f05a862464b05408df39" split="50" />
      </podcast:value>
    </item>
  </channel>
</rss>`;

    const parsed = parsePodcastFeedXml(
      twibXml,
      'https://feeds.fountain.fm/40huHEEF6JMPGYctMuUI'
    );
    assert.ok(parsed.podcast.valueBlock, 'channel valueBlock should parse cleanly');
    assert.equal(parsed.podcast.valueBlock.method, 'keysend');
    assert.equal(parsed.podcast.valueBlock.recipients.length, 3);
    assert.equal(parsed.podcast.valueBlock.recipients[0].name, 'Chris');
    assert.equal(parsed.podcast.valueBlock.recipients[0].type, 'node');
    assert.equal(parsed.podcast.valueBlock.recipients[0].split, 90);
    assert.equal(parsed.podcast.valueBlock.recipients[1].customKey, '696969');
    assert.equal(parsed.podcast.valueBlock.recipients[2].type, 'lnaddress');
    assert.equal(parsed.podcast.valueBlock.recipients[2].address, 'boostbot@fountain.fm');
    assert.equal(parsed.podcast.valueBlock.recipients[2].fee, true);

    assert.ok(parsed.episodes[0].valueBlock, 'episode valueBlock should parse cleanly');
    assert.equal(parsed.episodes[0].valueBlock.method, 'lnaddress');
    assert.equal(parsed.episodes[0].valueBlock.recipients.length, 2);

    // Podcast Index API feed.value preserved through mapPodcastIndexFeed + mergeDirectoryResults
    const piMapped = mapPodcastIndexFeed({
      id: 6816288,
      title: 'This Week in Bitcoin',
      url: 'https://feeds.fountain.fm/40huHEEF6JMPGYctMuUI',
      author: 'Chris Fisher',
      artwork: 'https://cdn.example.com/twib.jpg',
      value: {
        model: { type: 'lightning', method: 'keysend', suggested: '0.00005000' },
        destinations: [
          {
            name: 'Chris',
            type: 'node',
            address: '037d284d2d7e6cec7623adbe600450a73b42fb90800989f05a862464b05408df39',
            split: 90,
          },
          {
            name: 'Fountain',
            type: 'lnaddress',
            address: 'boostbot@fountain.fm',
            split: 2,
            fee: true,
          },
        ],
      },
    });
    assert.ok(piMapped?.valueBlock);
    assert.equal(piMapped.valueBlock.recipients.length, 2);

    const merged = mergeDirectoryResults(
      [
        {
          id: 'it_twib',
          title: 'This Week in Bitcoin',
          author: 'Chris Fisher',
          artworkUrl: 'https://cdn.example.com/twib-apple.jpg',
          feedUrl: 'https://feeds.fountain.fm/40huHEEF6JMPGYctMuUI',
          genres: ['Technology'],
          source: 'itunes',
        },
      ],
      [piMapped],
      10
    );
    assert.equal(merged.length, 1);
    assert.ok(merged[0].valueBlock, 'Podcast Index valueBlock must survive merge with iTunes result');
    assert.equal(merged[0].valueBlock.recipients[0].name, 'Chris');
  });

  it('resolves Pear P2P CRDT equal-updatedAt conflicts deterministically and symmetrically across subscriptions, episodes, and playlists', () => {
    const tieTs = 1_750_000_000_000;
    const feedUrl = 'https://feeds.example.com/crdt.xml';
    const epKey = `${feedUrl}::ep-tie-1`;

    const snapA: PearSyncSnapshot = {
      version: 1,
      deviceId: 'dev_alpha',
      generatedAt: tieTs,
      subscriptions: {
        [feedUrl]: {
          feedUrl,
          subscribed: true,
          title: 'Show A',
          updatedAt: tieTs,
          settings: {
            ...DEFAULT_PODCAST_SETTINGS,
            playbackSpeed: 1.5,
          },
        },
      },
      episodes: {
        [epKey]: {
          podcastFeedUrl: feedUrl,
          guid: 'ep-tie-1',
          positionMs: 120_000,
          durationMs: 600_000,
          isPlayed: false,
          isStarred: true,
          bookmarks: [
            { id: 'bm_a', episodeId: 'e1', positionMs: 30_000, note: 'From A', createdAt: tieTs },
          ],
          updatedAt: tieTs,
        },
      },
      playlists: {
        pl_tie: {
          id: 'pl_tie',
          deleted: false,
          updatedAt: tieTs,
          playlist: {
            id: 'pl_tie',
            name: 'Alpha List',
            icon: 'list',
            isSmart: false,
            isBuiltIn: false,
            sortOrder: 'manual',
            displayOrder: 5,
            manualEpisodeIds: ['e1'],
            continuousPlay: true,
            createdAt: tieTs - 1000,
            updatedAt: tieTs,
          },
        },
      },
      deletedBookmarks: {},
    };

    const snapB: PearSyncSnapshot = {
      version: 1,
      deviceId: 'dev_beta',
      generatedAt: tieTs,
      subscriptions: {
        [feedUrl]: {
          feedUrl,
          subscribed: true,
          title: 'Show B',
          updatedAt: tieTs,
          settings: {
            ...DEFAULT_PODCAST_SETTINGS,
            playbackSpeed: 2.0,
          },
        },
      },
      episodes: {
        [epKey]: {
          podcastFeedUrl: feedUrl,
          guid: 'ep-tie-1',
          positionMs: 240_000,
          durationMs: 600_000,
          isPlayed: true,
          playedAt: tieTs,
          isStarred: false,
          bookmarks: [
            { id: 'bm_b', episodeId: 'e1', positionMs: 90_000, note: 'From B', createdAt: tieTs },
          ],
          updatedAt: tieTs,
        },
      },
      playlists: {
        pl_tie: {
          id: 'pl_tie',
          deleted: false,
          updatedAt: tieTs,
          playlist: {
            id: 'pl_tie',
            name: 'Beta List',
            icon: 'list',
            isSmart: false,
            isBuiltIn: false,
            sortOrder: 'manual',
            displayOrder: 5,
            manualEpisodeIds: ['e2'],
            continuousPlay: false,
            createdAt: tieTs - 1000,
            updatedAt: tieTs,
          },
        },
      },
      deletedBookmarks: {},
    };

    const ab = mergePearSnapshots(snapA, snapB);
    const ba = mergePearSnapshots(snapB, snapA);

    // Both devices MUST converge to identical winning values on equal updatedAt!
    assert.deepEqual(ab.merged.subscriptions[feedUrl], ba.merged.subscriptions[feedUrl]);
    assert.deepEqual(ab.merged.episodes[epKey], ba.merged.episodes[epKey]);
    assert.deepEqual(ab.merged.playlists.pl_tie, ba.merged.playlists.pl_tie);

    // Union of bookmarks from BOTH peers must survive regardless of which record won the LWW tie!
    assert.deepEqual(
      ab.merged.episodes[epKey].bookmarks.map((b) => b.id).sort(),
      ['bm_a', 'bm_b']
    );
    assert.deepEqual(
      ba.merged.episodes[epKey].bookmarks.map((b) => b.id).sort(),
      ['bm_a', 'bm_b']
    );

    // Re-merging converged states is idempotent (changed === false)
    const abAgain = mergePearSnapshots(ab.merged, ba.merged);
    assert.equal(abAgain.changed, false);
  });

  it('canonicalizes gPodder server URLs consistently and advances sync cursors ONLY from GET pulls (never POST upload timestamps)', async () => {
    assert.equal(
      canonicalizeGPodderServerUrl('https://GPodder.Example.COM/'),
      'https://gpodder.example.com'
    );
    assert.equal(
      canonicalizeGPodderServerUrl('  https://cloud.example.com/index.php/apps/gpoddersync///  '),
      'https://cloud.example.com/index.php/apps/gpoddersync'
    );
    assert.notEqual(
      canonicalizeGPodderServerUrl('https://server-a.example.com'),
      canonicalizeGPodderServerUrl('https://server-b.example.com')
    );

    const origFetch = globalThis.fetch;
    const calls: Array<{ method: string; url: string }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ method, url });

      // POST uploads deliberately return MUCH larger timestamps (9000 / 9500) than GET pulls (1000 / 1200)
      if (method === 'POST' && url.includes('/subscriptions')) {
        return new Response(JSON.stringify({ timestamp: 9000 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (method === 'GET' && url.includes('/subscriptions')) {
        return new Response(
          JSON.stringify({
            add: ['https://remote.example.com/feed.xml'],
            remove: [],
            timestamp: 1000,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (method === 'POST' && url.includes('/episodes')) {
        return new Response(JSON.stringify({ timestamp: 9500 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (method === 'GET' && url.includes('/episodes')) {
        return new Response(
          JSON.stringify({
            actions: [],
            timestamp: 1200,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof globalThis.fetch;

    try {
      const res = await performGPodderSync(
        {
          ...DEFAULT_GLOBAL_SETTINGS.gpodder,
          enabled: true,
          serverUrl: 'https://gpodder.example.com',
          username: 'alice',
          hasPassword: true,
          deviceId: 'spruce-test',
          lastSyncedAt: null,
          lastSubscriptionsTimestamp: 500,
          lastActionsTimestamp: 600,
        },
        'test-secret-pw',
        ['https://local-add.example.com/feed.xml'],
        [],
        [
          {
            id: 'act_1',
            podcastUrl: 'https://local-add.example.com/feed.xml',
            episodeUrl: 'https://local-add.example.com/ep1.mp3',
            guid: 'g1',
            action: 'play',
            timestamp: '2026-01-01T00:00:00.000Z',
            started: 0,
            position: 42,
            total: 100,
            synced: false,
          },
        ]
      );

      assert.equal(res.subscriptionsPushed, true);
      assert.deepEqual(res.actionsUploadedIds, ['act_1']);
      assert.deepEqual(res.addedFeedUrls, ['https://remote.example.com/feed.xml']);
      // Pull cursors MUST reflect GET timestamps (1000 / 1200), NEVER POST upload timestamps (9000 / 9500)!
      assert.equal(res.subscriptionsTimestamp, 1000);
      assert.equal(res.actionsTimestamp, 1200);
      assert.equal(calls.length, 4);

      // Manual Sync Now MUST still be permitted with { allowWhenDisabled: true } when enabled=false
      const disabledCfg = {
        ...DEFAULT_GLOBAL_SETTINGS.gpodder,
        enabled: false,
        serverUrl: 'https://gpodder.example.com',
        username: 'alice',
        hasPassword: true,
        deviceId: 'spruce-test',
        lastSyncedAt: null,
        lastSubscriptionsTimestamp: 500,
        lastActionsTimestamp: 600,
      };
      await assert.rejects(
        () => performGPodderSync(disabledCfg, 'test-secret-pw', [], [], []),
        /not configured/i
      );
      const manualRes = await performGPodderSync(
        disabledCfg,
        'test-secret-pw',
        [],
        [],
        [],
        { allowWhenDisabled: true }
      );
      assert.equal(manualRes.subscriptionsTimestamp, 1000);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('keeps undone/rewound Smart Skip ad ranges dismissed even when AI boundaries shift slightly on refresh', () => {
    const { autoSkip: initialSegments } = resolveEpisodeAdSegments({
      aiSegments: [
        { startSec: 120, endSec: 165, sponsor: 'AcmeVPN', confidence: 0.92 },
        { startSec: 600, endSec: 645, sponsor: 'CloudHost', confidence: 0.9 },
      ],
      durationSec: 1800,
    });
    assert.equal(initialSegments.length, 2);

    // User undoes the first auto-skip; session remembers both exact key AND [startSec, endSec] range
    const dismissedKeys = new Set<string>([initialSegments[0].key]);
    const dismissedRanges = [
      { startSec: initialSegments[0].startSec, endSec: initialSegments[0].endSec },
    ];

    // Later, AI ad timestamps update slightly (118s-168s instead of 120s-165s -> brand-new key!)
    const { autoSkip: updatedSegments } = resolveEpisodeAdSegments({
      aiSegments: [
        { startSec: 118, endSec: 168, sponsor: 'AcmeVPN', confidence: 0.96 },
        { startSec: 600, endSec: 645, sponsor: 'CloudHost', confidence: 0.9 },
      ],
      durationSec: 1800,
    });
    assert.notEqual(updatedSegments[0].key, initialSegments[0].key);

    // Overlapping updated ad MUST stay suppressed by dismissedRanges!
    assert.equal(
      isSmartSkipSegmentDismissed(updatedSegments[0], dismissedKeys, dismissedRanges),
      true
    );
    assert.equal(
      findSmartSkipTarget(125, updatedSegments, dismissedKeys, dismissedRanges),
      null
    );

    // Disjoint second ad at 600s-645s MUST still trigger cleanly!
    assert.equal(
      isSmartSkipSegmentDismissed(updatedSegments[1], dismissedKeys, dismissedRanges),
      false
    );
    const secondTarget = findSmartSkipTarget(
      605,
      updatedSegments,
      dismissedKeys,
      dismissedRanges
    );
    assert.equal(secondTarget?.sponsor, 'CloudHost');
  });

  it('resolves chapter artwork only for the current chapter and falls back when its file disappears', () => {
    const first = 'file:///cache/chapter-images/' + 'a'.repeat(64) + '.jpg';
    const last = 'https://example.org/third.png';
    const chapters = [
      { id: 'id3:1', title: 'One', startMs: 0, imageUrl: first },
      { id: 'id3:2', title: 'Two', startMs: 1000 },
      { id: 'id3:3', title: 'Three', startMs: 2000, imageUrl: last },
    ];
    const podcast = { artworkUrl: 'show.jpg' };
    const cover = resolveEpisodeArtwork({ artworkUrl: 'episode.jpg' }, podcast);
    const at = (ms: number) => chapters[findActiveChapterIndex(chapters, ms)]?.imageUrl;
    assert.deepEqual([0, 1000, 2000, 1000, 0].map((ms) => resolveChapterArtwork(at(ms), cover, false)),
      [first, 'episode.jpg', last, 'episode.jpg', first]);
    assert.equal(resolveChapterArtwork(at(0), cover, true), 'episode.jpg');
    assert.equal(resolveChapterArtwork(at(0), resolveEpisodeArtwork({}, podcast), true), 'show.jpg');
    assert.equal(resolveChapterArtwork(undefined, cover, false), 'episode.jpg');
  });

  it('shows a chapter picture only until its own end, then the episode artwork until a new picture', () => {
    const picture = 'chapter-image:' + 'b'.repeat(64) + '.png';
    const chapters = [
      { id: 'id3:1', title: 'Pictured', startMs: 0, endMs: 30_000, imageUrl: picture },
      { id: 'id3:2', title: 'Plain', startMs: 90_000, endMs: 120_000 },
      { id: 'id3:3', title: 'Open', startMs: 150_000, imageUrl: picture },
    ];
    const shown = (ms: number) => {
      const chapter = chapters[findActiveChapterIndex(chapters, ms)];
      return resolveChapterArtwork(isPastChapterEnd(chapter, ms) ? undefined : chapter?.imageUrl, 'episode.jpg', false);
    };
    assert.deepEqual([0, 29_999, 30_000, 45_000, 90_000, 130_000, 150_000, 9_000_000].map(shown),
      [picture, picture, 'episode.jpg', 'episode.jpg', 'episode.jpg', 'episode.jpg', picture, picture]);
    // An end at or before the start is no end at all.
    assert.equal(isPastChapterEnd({ ...chapters[0], endMs: 0 }, 60_000), false);
    assert.equal(isPastChapterEnd(undefined, 60_000), false);
  });

  it('resolves custom podcast artwork override above episode artwork and handles case-insensitive pairing links', () => {
    const pod = makePodcast({
      id: 'art_pod',
      artworkUrl: 'https://cdn.example.com/pod.jpg',
      settings: {
        ...DEFAULT_PODCAST_SETTINGS,
        customArtworkUrl: 'https://cdn.example.com/custom.jpg',
      },
    });
    const ep = makeEpisode({
      id: 'art_ep',
      podcastId: 'art_pod',
      artworkUrl: 'https://cdn.example.com/ep.jpg',
    });
    assert.equal(resolvePodcastArtwork(pod), 'https://cdn.example.com/custom.jpg');
    assert.equal(resolveEpisodeArtwork(ep, pod), 'https://cdn.example.com/custom.jpg');

    const noCustomPod = makePodcast({
      id: 'art_pod_2',
      artworkUrl: 'https://cdn.example.com/pod2.jpg',
    });
    assert.equal(resolveEpisodeArtwork(ep, noCustomPod), 'https://cdn.example.com/ep.jpg');
    assert.equal(
      resolveEpisodeArtwork({ ...ep, artworkUrl: '  ' }, noCustomPod),
      'https://cdn.example.com/pod2.jpg'
    );

    const sampleKey = 'a'.repeat(64);
    assert.equal(parsePearPairingInput(`SPRUCE://pair?key=${sampleKey}`), sampleKey);
    assert.equal(parsePearPairingInput(`PINE-SYNC://pair?key=${sampleKey}`), sampleKey);

    // Smart Playlist date tie-breaker falls back cleanly to addedAt when pubDate is 0
    const undatedOld = makeEpisode({
      id: 'u_old',
      podcastId: 'art_pod',
      pubDate: 0,
      addedAt: 1000,
    });
    const undatedNew = makeEpisode({
      id: 'u_new',
      podcastId: 'art_pod',
      pubDate: 0,
      addedAt: 5000,
    });
    const sortedUndated = sortEpisodesForPlaylist(
      [undatedOld, undatedNew],
      'newest_first',
      { art_pod: pod }
    );
    assert.deepEqual(
      sortedUndated.map((e) => e.id),
      ['u_new', 'u_old']
    );
  });

  it('builds bounded Apple CarPlay Audio library snapshots, speed cycles, chapters, and up-next queues', () => {
    assert.equal(getNextCarPlaySpeed(1.0), 1.25);
    assert.equal(getNextCarPlaySpeed(1.25), 1.5);
    assert.equal(getNextCarPlaySpeed(1.5), 1.75);
    assert.equal(getNextCarPlaySpeed(1.75), 2.0);
    assert.equal(getNextCarPlaySpeed(2.0), 1.0);
    assert.equal(getNextCarPlaySpeed(1.1), 1.25);

    const podA = makePodcast({
      id: 'cp_pod_a',
      title: 'Beta Show',
      artworkUrl: 'https://cdn.example.com/beta.jpg',
      explicit: true,
    });
    const podB = makePodcast({
      id: 'cp_pod_b',
      title: 'Alpha Show',
      artworkUrl: 'http://insecure.example.com/alpha.jpg',
    });

    const ep1 = makeEpisode({
      id: 'cp_ep_1',
      podcastId: 'cp_pod_a',
      title: 'First Drive',
      durationMs: 3600_000,
      positionMs: 1800_000,
      pubDate: Date.now() - 3600_000,
      downloadStatus: 'downloaded',
      isPlayed: false,
      isStarred: true,
      chapters: [
        { id: 'c2', title: 'Deep Dive', startMs: 600_000 },
        { id: 'c1', title: 'Intro', startMs: 0 },
      ],
    });
    const ep2 = makeEpisode({
      id: 'cp_ep_2',
      podcastId: 'cp_pod_b',
      title: 'Second Drive',
      durationMs: 1800_000,
      positionMs: 0,
      pubDate: Date.now(),
      downloadStatus: 'not_downloaded',
      isPlayed: false,
      isStarred: false,
    });
    const epPlayed = makeEpisode({
      id: 'cp_ep_3',
      podcastId: 'cp_pod_a',
      title: 'Already Done',
      durationMs: 1200_000,
      positionMs: 1200_000,
      pubDate: Date.now() - 86_400_000,
      downloadStatus: 'not_downloaded',
      isPlayed: true,
      isStarred: false,
    });

    const playlists = createBuiltInPlaylists();
    const snap = buildCarPlayLibrarySnapshot({
      podcasts: [podA, podB],
      episodes: [ep1, ep2, epPlayed],
      playlists,
      settings: DEFAULT_GLOBAL_SETTINGS,
      playback: {
        currentEpisodeId: 'cp_ep_1',
        queueEpisodeIds: ['cp_ep_1', 'cp_ep_2'],
        isPlaying: true,
        positionMs: 1800_000,
        durationMs: 3600_000,
        playbackSpeed: 1.5,
      },
    });

    assert.equal(snap.unplayedPlaylistId, 'pl_unplayed');
    assert.deepEqual(snap.unplayedEpisodeIds, ['cp_ep_2', 'cp_ep_1']);
    assert.deepEqual(snap.downloadedEpisodeIds, ['cp_ep_1']);
    // Podcasts sorted alphabetically; http artwork is asked for over https (`secureImageUrl`)
    assert.deepEqual(
      snap.podcasts.map((p) => p.title),
      ['Alpha Show', 'Beta Show']
    );
    assert.equal(snap.podcasts[0].artworkUrl, 'https://insecure.example.com/alpha.jpg');
    assert.equal(snap.podcasts[1].artworkUrl, 'https://cdn.example.com/beta.jpg');
    assert.equal(snap.podcasts[1].subtitle, '1 unplayed');

    // Episode dictionary contains progress, explicit flag, and compact subtitle
    assert.equal(snap.episodes['cp_ep_1'].progress, 0.5);
    assert.equal(snap.episodes['cp_ep_1'].isExplicit, true);
    assert.equal(snap.episodes['cp_ep_1'].isDownloaded, true);
    assert.match(formatCarPlayEpisodeSubtitle(ep1, podA, 1.0), /Beta Show/);

    // Now Playing includes sorted chapters & upcoming queue without repeating current episode
    assert.equal(snap.nowPlaying.episodeId, 'cp_ep_1');
    assert.equal(snap.nowPlaying.isPlaying, true);
    assert.equal(snap.nowPlaying.isStarred, true);
    assert.equal(snap.nowPlaying.playbackSpeed, 1.5);
    assert.deepEqual(
      snap.nowPlaying.chapters.map((c) => c.title),
      ['Intro', 'Deep Dive']
    );
    assert.deepEqual(snap.nowPlaying.upNextEpisodeIds, ['cp_ep_2']);
  });
});

describe('Perf quick wins R1: fractional maxEpisodes truncation (F16)', () => {
  it('countPlaylistMatches truncates fractional maxEpisodes identically to evaluatePlaylist slice', () => {
    const pod = makePodcast({ id: 'pod_frac', subscribedAt: 0 });
    const eps = [
      makeEpisode({ id: 'e1', podcastId: 'pod_frac', pubDate: 2000, isPlayed: false }),
      makeEpisode({ id: 'e2', podcastId: 'pod_frac', pubDate: 1000, isPlayed: false }),
    ];
    const podcastsById = { [pod.id]: pod };
    for (const maxEpisodes of [0.5, 1.5, 2.9]) {
      const rules = { ...DEFAULT_SMART_RULES, playStatus: 'any' as const, maxEpisodes };
      const playlist: Playlist = {
        id: 'pl_frac',
        name: 'Frac',
        icon: 'list',
        isSmart: true,
        isBuiltIn: false,
        sortOrder: 'newest_first',
        continuousPlay: true,
        rules,
        manualEpisodeIds: [],
        displayOrder: 0,
        createdAt: 0,
        updatedAt: 0,
      };
      const expected = evaluatePlaylist(playlist, eps, podcastsById, 3000).length;
      const actual = countPlaylistMatches({
        isSmart: true,
        rules,
        episodes: eps,
        podcastsById,
        nowMs: 3000,
      });
      assert.equal(actual, expected, `maxEpisodes=${maxEpisodes}`);
    }
  });

  it('F9: countPlaylistMatches coerces restored numeric-string and primitive maxEpisodes identically to evaluatePlaylist slice', () => {
    const pod = makePodcast({ id: 'pod_str_limit', subscribedAt: 0 });
    const eps = [
      makeEpisode({ id: 's1', podcastId: 'pod_str_limit', pubDate: 3000, isPlayed: false }),
      makeEpisode({ id: 's2', podcastId: 'pod_str_limit', pubDate: 2000, isPlayed: false }),
      makeEpisode({ id: 's3', podcastId: 'pod_str_limit', pubDate: 1000, isPlayed: false }),
    ];
    const podcastsById = { [pod.id]: pod };
    for (const rawLimit of ['1', '1.5', '0.5', '0', '-1', 'Infinity', 'abc', true]) {
      const restored = normalizeBackupPlaylist(
        {
          id: 'pl_str_limit',
          name: 'Restored',
          isSmart: true,
          rules: { ...DEFAULT_SMART_RULES, playStatus: 'any', maxEpisodes: rawLimit },
        },
        0
      );
      assert.ok(restored && restored.rules);
      const expected = evaluatePlaylist(restored, eps, podcastsById, 4000).length;
      const preview = countPlaylistMatches({
        isSmart: true,
        rules: restored.rules,
        episodes: eps,
        podcastsById,
        nowMs: 4000,
      });
      const summary = evaluatePlaylistSummary(restored, eps, podcastsById, 4000).count;
      assert.equal(preview, expected, `preview mismatch for maxEpisodes=${JSON.stringify(rawLimit)}`);
      assert.equal(summary, expected, `summary mismatch for maxEpisodes=${JSON.stringify(rawLimit)}`);
    }
  });

  it('nextSmartRulesAgeExpiryMs finds exact earliest expiry boundary and ignores archived or already-expired episodes (F15)', () => {
    const DAY = 86_400_000;
    const now = 100 * DAY;
    const episodes = [
      makeEpisode({ id: 'expired', pubDate: now - DAY - 5000, isArchived: false }),
      makeEpisode({ id: 'archived', pubDate: now - DAY + 500, isArchived: true }),
      makeEpisode({ id: 'soon', pubDate: now - DAY + 1000, isArchived: false }),
      makeEpisode({ id: 'later', pubDate: now - DAY + 10_000, isArchived: false }),
    ];
    assert.equal(nextSmartRulesAgeExpiryMs(episodes, { age: 'any' }, now), null);
    const nextExpiry = nextSmartRulesAgeExpiryMs(episodes, { age: '24h' }, now);
    assert.equal(nextExpiry, now + 1001);

    const pod = makePodcast({ id: episodes[0].podcastId, subscribedAt: 0 });
    const rules = { ...DEFAULT_SMART_RULES, playStatus: 'any' as const, age: '24h' as const };
    assert.equal(
      countPlaylistMatches({ isSmart: true, rules, episodes, podcastsById: { [pod.id]: pod }, nowMs: now }),
      2
    );
    assert.equal(
      countPlaylistMatches({ isSmart: true, rules, episodes, podcastsById: { [pod.id]: pod }, nowMs: nextExpiry! }),
      1
    );
  });
});

describe('Hidden show exclusions', () => {
  const normal = makePodcast({ settings: { ...DEFAULT_PODCAST_SETTINGS, autoDownload: 'latest_1' } });
  const hidden = { ...normal, id: 'hidden', feedUrl: 'https://hidden.example/rss', notSubscribed: true };
  const shows = [normal, hidden];
  const eps = shows.map(p => makeEpisode({ id: p.id, podcastId: p.id, positionMs: 1 }));
  it('schedules subscriptions only', () => {
    assert.deepEqual(selectDuePodcasts(shows, 60), [normal]);
  });
  it('exports only subscribed outlines', () => {
    assert.deepEqual(parseOpml(exportOpml(shows)).map(p => p.title), [normal.title]);
  });
  it('disables new episode downloads for hidden shows even when touched', () => {
    assert.deepEqual(shows.flatMap((p, i) => selectEpisodesForAutoDownload(p, [eps[i]], DEFAULT_GLOBAL_SETTINGS)), [normal.id]);
  });
  it('excludes hidden episodes from smart downloads before the playlist limit', () => {
    const pl: Playlist = {
      id: 'auto', name: 'All', icon: 'list', isSmart: true, sortOrder: 'newest_first', continuousPlay: true,
      rules: { ...DEFAULT_SMART_RULES, maxEpisodes: 1, autoDownloadMatching: true },
      manualEpisodeIds: [], displayOrder: 0, createdAt: 1, updatedAt: 1,
    };
    const rows = [eps[0], { ...eps[1], pubDate: eps[0].pubDate + 1 }];
    assert.deepEqual(selectSmartPlaylistAutoDownloadIds([pl], rows, { [normal.id]: normal, hidden }), [normal.id]);
  });
  it('a visible import occupying the smart playlist limit does not admit an extra download', () => {
    const pl: Playlist = {
      id: 'auto', name: 'All', icon: 'list', isSmart: true, sortOrder: 'newest_first', continuousPlay: true,
      rules: { ...DEFAULT_SMART_RULES, playStatus: 'any', maxEpisodes: 1, autoDownloadMatching: true },
      manualEpisodeIds: [], displayOrder: 0, createdAt: 1, updatedAt: 1,
    };
    const imported = { ...normal, id: 'import', isImportedMedia: true };
    const rows = [eps[0], { ...eps[0], id: 'import', podcastId: 'import', pubDate: eps[0].pubDate + 1 }];
    const pods = { [normal.id]: normal, import: imported };
    assert.equal(evaluatePlaylist(pl, rows, pods)[0].id, 'import');
    assert.deepEqual(selectSmartPlaylistAutoDownloadIds([pl], rows, pods), []);
  });
  it('omits hidden rows before manual and smart playlist sorting and limits', () => {
    const pl: Playlist = {
      id: 'list', name: 'List', icon: 'list', isSmart: false, sortOrder: 'manual', continuousPlay: true,
      rules: { ...DEFAULT_SMART_RULES, maxEpisodes: 1 }, manualEpisodeIds: ['hidden', normal.id],
      displayOrder: 0, createdAt: 1, updatedAt: 1,
    };
    const pods = { hidden, [normal.id]: normal };
    assert.deepEqual(evaluatePlaylist(pl, eps, pods), [eps[0]]);
    assert.equal(countPlaylistMatches({ isSmart: false, manualEpisodeIds: pl.manualEpisodeIds, episodes: eps, podcastsById: pods }), 1);
    assert.equal(evaluatePlaylistSummary(pl, eps, pods).count, 1);
    const smartPl: Playlist = { ...pl, isSmart: true, sortOrder: 'newest_first' };
    const smartRows = [{ ...eps[1], pubDate: eps[0].pubDate + 1 }, eps[0]];
    assert.deepEqual(evaluatePlaylist(smartPl, smartRows, pods), [eps[0]]);
    assert.equal(countPlaylistMatches({ isSmart: true, rules: smartPl.rules, episodes: smartRows, podcastsById: pods }), 1);
    assert.equal(evaluatePlaylistSummary({ ...smartPl, rules: { ...DEFAULT_SMART_RULES } }, smartRows, pods).count, 1);
  });
  it('omits hidden CarPlay shows, queued and downloaded episodes', () => {
    const snap = buildCarPlayLibrarySnapshot({
      podcasts: shows, episodes: eps.map(e => ({ ...e, downloadStatus: 'downloaded' })), playlists: [],
      settings: DEFAULT_GLOBAL_SETTINGS, playback: { currentEpisodeId: normal.id, queueEpisodeIds: ['hidden'],
        isPlaying: true, positionMs: 1, durationMs: 100, playbackSpeed: 1 },
    });
    assert.deepEqual(snap.podcasts.map(p => p.id), [normal.id]);
    assert.ok(!JSON.stringify(snap).includes('hidden'));
  });
  it('hides the current episode even in standalone CarPlay updates', () => {
    const now = buildCarPlayNowPlayingPayload({
      episodes: eps, podcastsById: { hidden, [normal.id]: normal },
      playback: { currentEpisodeId: 'hidden', queueEpisodeIds: ['hidden', normal.id],
        isPlaying: true, positionMs: 1, durationMs: 100, playbackSpeed: 1 },
    });
    assert.equal(now.episodeId, null);
    assert.equal(now.isPlaying, false);
    assert.deepEqual(now.upNextEpisodeIds, [normal.id]);
  });
});

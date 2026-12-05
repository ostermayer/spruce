import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
// The Archive suite runs with this file; package.json lists the suites npm test runs.
import './archive.test';

import {
  applyServerNoteToLocal,
  AUDIO_FP_FULL_THRESHOLD,
  AUDIO_FP_SLICE_BYTES,
  BookmarkLike,
  buildObsidianFilename,
  buildObsidianNewUri,
  buildRerankCandidates,
  canQueueNewNoteJob,
  checkNotesHealthApi,
  computeAudioFingerprintHash,
  computeEpisodeKey,
  correlateBookmarksWithNote,
  createLocalEpisodeNoteStub,
  createNotesWalletApi,
  createTopupInvoiceApi,
  DEFAULT_NOTES_API_URL,
  DEFAULT_NOTES_PREFERENCES,
  DEFAULT_NOTES_PRICING,
  EMPTY_NOTES_WALLET,
  EpisodeNote,
  estimateBackfillApi,
  estimateBackfillLocally,
  extractMatchingTranscriptSlices,
  extractNoteTopicsCovered,
  formatTimestampSec,
  formatUsdFromMicros,
  generateBulkMarkdownDigest,
  generateObsidianMarkdown,
  getNotesApiUrl,
  getNotesWalletBalanceApi,
  hasUsableCredits,
  isPodcastExcludedFromNotes,
  isPrivateEpisodeForNotes,
  isValidAudioHash,
  isValidCreditKey,
  isValidEpisodeKey,
  lookupAdTimestampsApi,
  lookupEpisodeNoteApi,
  matchesTermInText,
  MICROS_PER_USD,
  normalizeAdSegments,
  normalizeExcludedFeedUrls,
  normalizeServerNotePayload,
  NotesApiError,
  NotesFetchLike,
  NotesWalletState,
  parseNaturalSearchIntent,
  parseTemporalQuery,
  pollNoteJobApi,
  pollTopupInvoiceStatusApi,
  queueEpisodeNoteApi,
  renderEpisodeNoteMarkdown,
  resolveUniqueObsidianFilename,
  sanitizeAudioClips,
  searchNotesHybridPure,
  searchNotesLocally,
  sha256Hex,
  manualCaptureStep,
  resolveStoredNotesPreferences,
  shouldAutoQueueEpisodeForNotes,
  stripAdSegmentsFromTranscript,
  toggleExcludedFeedUrl,
  validateClipWindow,
} from '../notes/notesModel';
import {
  archiveEpisodeApi,
  daysUntil,
  DEFAULT_ARCHIVE_PREFERENCES,
  estimateArchiveMonthlyMicros,
  estimateEpisodeCostMicros,
  formatArchiveMonthlyCost,
  formatArchiveSize,
  getArchiveDownloadUrlApi,
  listArchivedEpisodesApi,
  normalizeArchivePreferences,
  normalizeCreditKey,
  removeArchivedEpisodeApi,
  isPrivateNoteSource,
  isRetryableNotesError,
  NOTES_ARCHIVE_STORE_TIMEOUT_MS,
  NOTES_CLIP_TIMEOUT_MS,
  NOTES_FETCH_TIMEOUT_MS,
  NOTES_SEARCH_TIMEOUT_MS,
  resolveTopupBounds,
  searchExpandApi,
} from '../notes/notesModel';
import { HybridSearchScheduler, SchedulerClock } from '../notes/hybridSearchScheduler';
import { formatTopupLimitUsd, parseCustomTopupUsd } from '../notes/topupAmount';
import {
  mergePendingTopup,
  PENDING_TOPUP_EXPIRY_GRACE_MS,
  PENDING_TOPUP_SOFT_CAP,
} from '../notes/pendingTopups';
import {
  countNotesByStatus,
  describeAiSearchPill,
  filterNotesByStatus,
} from '../notes/notesListModel';
import { buildQueueNotePayload, getNotesCaptureBlock } from '../notes/noteCapture';
import { buildClipQuoteShareMessage, resolveExportMarkdown } from '../notes/noteSharing';
import {
  nextSheetPresentation,
  SHEET_AT_REST,
  sheetArrived,
  SheetPresentationState,
} from '../../components/sheetPresentation';

const SAMPLE_CREDIT_KEY =
  'pine_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const SAMPLE_BOLT11 =
  'lnbc50000n1pj9qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7l';
const FIXED_NOW_MS = Date.UTC(2026, 6, 15, 12, 0, 0); // July 15, 2026

function makeSampleNote(overrides?: Partial<EpisodeNote>): EpisodeNote {
  const feedUrl = overrides?.feedUrl ?? 'https://feeds.example.com/culinary-craft.xml';
  const guid = overrides?.episodeGuid ?? 'ep-2025-knives';
  const mediaUrl =
    overrides?.mediaUrl ?? 'https://cdn.example.com/audio/ep-2025-knives.mp3';
  const episodeKey =
    overrides?.episodeKey ?? computeEpisodeKey({ feedUrl, guid, mediaUrl });

  return {
    id: episodeKey,
    episodeKey,
    episodeId: overrides?.episodeId ?? 'local_ep_1',
    podcastId: overrides?.podcastId ?? 'local_pod_1',
    podcastTitle: overrides?.podcastTitle ?? 'Culinary Craft Podcast',
    episodeTitle: overrides?.episodeTitle ?? 'Mastering Japanese Kitchen Blades',
    feedUrl,
    episodeGuid: guid,
    mediaUrl,
    publishedAt: overrides?.publishedAt ?? Date.UTC(2025, 4, 10), // May 10, 2025
    listenedAt: overrides?.listenedAt ?? Date.UTC(2025, 4, 12), // May 12, 2025
    durationSec: overrides?.durationSec ?? 3600,
    status: overrides?.status ?? 'ready',
    summary:
      overrides?.summary ??
      'An in-depth conversation on high-carbon steel cutting knives, whetstone sharpening angles, and kitchen ergonomics.',
    highlights: overrides?.highlights ?? [
      { timeSec: 125, text: 'Why high-carbon steel cutting knives keep an edge longer' },
      { timeSec: 740, text: 'Choosing a 1000-grit vs 6000-grit whetstone for daily honing' },
    ],
    booksAndTools: overrides?.booksAndTools ?? [
      'Shapton Kuromaku 1000 Whetstone',
      'Salt, Fat, Acid, Heat',
    ],
    peopleAndOrgs: overrides?.peopleAndOrgs ?? ['Kenji Lopez-Alt', 'Sakai Forging Guild'],
    links: overrides?.links ?? [
      { label: 'Sakai Forging Guide', url: 'https://example.com/sakai-guide' },
    ],
    figuresAndQuotes: overrides?.figuresAndQuotes ?? [
      {
        text: 'A sharp gyuto at 15 degrees glides through tomatoes effortlessly.',
        speaker: 'Kenji',
        timeSec: 745,
      },
    ],
    tags: overrides?.tags ?? ['cooking', 'knives'],
    transcript: overrides?.transcript ?? [
      {
        startSec: 110,
        endSec: 122,
        speaker: 'Host',
        text: 'Welcome back to the show. Today we are talking about kitchen tools.',
      },
      {
        startSec: 122,
        endSec: 138,
        speaker: 'Guest',
        text: 'People underestimate how much good cutting knives change how you enjoy cooking every evening.',
      },
      {
        startSec: 138,
        endSec: 152,
        speaker: 'Guest',
        text: 'Start with a single 8-inch chef knife and learn to maintain it with a whetstone.',
      },
      {
        startSec: 735,
        endSec: 752,
        speaker: 'Guest',
        text: 'Hold the blade at a steady 15 degree angle across the 1000-grit stone.',
      },
    ],
    notesMarkdown: overrides?.notesMarkdown ?? '',
    createdAt: overrides?.createdAt ?? Date.UTC(2025, 4, 12),
    updatedAt: overrides?.updatedAt ?? Date.UTC(2025, 4, 12),
    ...overrides,
  };
}

function makeMockFetch(
  handler: (
    url: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string }
  ) => { status: number; body: unknown; headers?: Record<string, string> }
): NotesFetchLike {
  return async (url, init) => {
    const res = handler(url, init);
    const hdrMap = new Map(
      Object.entries(res.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])
    );
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      headers: {
        get(name: string) {
          return hdrMap.get(name.toLowerCase()) ?? null;
        },
      },
      async text() {
        return typeof res.body === 'string' ? res.body : JSON.stringify(res.body);
      },
    };
  };
}

describe('Pure-JS SHA-256 & Canonical computeEpisodeKey', () => {
  it('matches Node crypto SHA-256 across empty, ASCII, multi-block, and UTF-8 emoji inputs', () => {
    const vectors = [
      '',
      'abc',
      'pine-ep-v1|feed:https://feeds.simplecast.com/BqbsxVfO|guid:ep-123',
      'a'.repeat(1000),
      '日本語テスト 🌲🎙️ cutting knives — café',
    ];
    for (const v of vectors) {
      const expected = crypto.createHash('sha256').update(v, 'utf8').digest('hex');
      assert.equal(sha256Hex(v), expected);
    }
  });

  it('computes identical canonical episodeKey regardless of host case, trailing slash, or query params', () => {
    const k1 = computeEpisodeKey({
      feedUrl: 'https://Feeds.Example.com/show/rss/',
      guid: '  episode-42  ',
    });
    const k2 = computeEpisodeKey({
      feedUrl: 'https://feeds.example.com/show/rss?utm_source=pine&ref=abc',
      guid: 'episode-42',
    });
    assert.equal(k1, k2);
    assert.equal(isValidEpisodeKey(k1), true);

    const expected = crypto
      .createHash('sha256')
      .update('pine-ep-v1|feed:https://feeds.example.com/show/rss|guid:episode-42', 'utf8')
      .digest('hex');
    assert.equal(k1, expected);
  });

  it('falls back cleanly to canonical mediaUrl when guid is missing', () => {
    const k1 = computeEpisodeKey({
      mediaUrl: 'https://CDN.Example.com/audio/Ep1.mp3/?token=ignoreme',
    });
    const k2 = computeEpisodeKey({
      mediaUrl: 'https://cdn.example.com/audio/Ep1.mp3',
    });
    assert.equal(k1, k2);
    assert.equal(isValidEpisodeKey(k1), true);
  });
});

describe('Obsidian-Ready Markdown Generator & URI Fallback', () => {
  it('renders YAML frontmatter and all 6 canonical sections with timestamps', () => {
    const note = makeSampleNote({
      episodeTitle: 'Episode "Quotes" & Blades',
    });
    const md = generateObsidianMarkdown(note);

    assert.match(md, /^---\n/);
    assert.match(md, /title: "Episode \\"Quotes\\" & Blades"/);
    assert.match(md, /podcast: "Culinary Craft Podcast"/);
    assert.match(md, /published: "2025-05-10"/);
    assert.match(md, /listened_at: "2025-05-12T00:00:00\.000Z"/);
    assert.match(md, new RegExp(`episode_key: "${note.episodeKey}"`));
    assert.match(md, /audio_url: "https:\/\/cdn\.example\.com\/audio\/ep-2025-knives\.mp3"/);
    assert.match(md, /feed_url: "https:\/\/feeds\.example\.com\/culinary-craft\.xml"/);
    assert.match(md, /generator: "Spruce"/);
    assert.match(md, /tags: \[podcast, spruce-notes, cooking, knives\]/);

    assert.ok(md.includes('## TL;DR'));
    assert.ok(md.includes('## Key Highlights'));
    assert.ok(md.includes('- **[02:05]** Why high-carbon steel cutting knives keep an edge longer'));
    assert.ok(md.includes('## Books, Tools & People Mentioned'));
    assert.ok(md.includes('- Shapton Kuromaku 1000 Whetstone'));
    assert.ok(md.includes('- Kenji Lopez-Alt'));
    assert.ok(md.includes('## Important Links & Resources'));
    assert.ok(md.includes('- [Sakai Forging Guide](https://example.com/sakai-guide)'));
    assert.ok(md.includes('## Figures, Stats & Notable Quotes'));
    assert.ok(md.includes('**[12:25]** A sharp gyuto'));
    assert.ok(md.includes('## Full Transcript'));
    assert.ok(md.includes('**[02:02]** **Guest:** People underestimate'));

    // Strips Markdown image tracking beacons (`![...](...)` and `<img ...>`)
    const injected = makeSampleNote({
      summary: 'Clean summary ![tracker](https://evil.example/px.png) <img src="https://evil.example/x.gif"> done.',
    });
    const safeMd = generateObsidianMarkdown(injected);
    assert.equal(safeMd.includes('https://evil.example'), false);
    assert.equal(safeMd.includes('!['), false);
    assert.equal(safeMd.includes('<img'), false);
  });

  it('builds safe Obsidian filenames and detects URL length limits for Share Sheet fallback', () => {
    const note = makeSampleNote({
      episodeTitle: 'Knives: Sharp/Clean? *Best* Tools',
    });
    const filename = buildObsidianFilename(note);
    assert.equal(filename.endsWith('.md'), true);
    assert.equal(/[<>:"/\\|?*]/.test(filename), false);

    const shortUri = buildObsidianNewUri(note);
    assert.equal(shortUri.exceedsUrlLimit, false);
    assert.ok(shortUri.uri?.startsWith('obsidian://new?name='));

    const hugeTranscript = Array.from({ length: 400 }, (_, i) => ({
      startSec: i * 10,
      endSec: (i + 1) * 10,
      text: 'This is a long podcast transcript sentence repeated to exceed OS URL scheme limits cleanly.',
    }));
    const longUri = buildObsidianNewUri(makeSampleNote({ transcript: hugeTranscript }));
    assert.equal(longUri.exceedsUrlLimit, true);
    assert.equal(longUri.uri, null);
  });

  it('formats timestamps properly for both MM:SS and H:MM:SS', () => {
    assert.equal(formatTimestampSec(0), '00:00');
    assert.equal(formatTimestampSec(125), '02:05');
    assert.equal(formatTimestampSec(3665), '1:01:05');
  });

  it('generates a bulk Markdown digest for Export All (.md)', () => {
    const n1 = makeSampleNote();
    const n2 = makeSampleNote({
      episodeGuid: 'ep-pending',
      status: 'pending_backfill',
    });
    const digest = generateBulkMarkdownDigest([n1, n2]);
    assert.ok(digest.includes('note_count: 1'));
    assert.ok(digest.includes('Mastering Japanese Kitchen Blades'));
    assert.ok(!digest.includes('ep-pending'));
  });
});

describe('100% On-Device Bookmark <-> Notes & Transcript Correlation', () => {
  it('correlates episode bookmarks to exact transcript segments, ±18s context, and nearest highlight', () => {
    const note = makeSampleNote();
    const bookmarks: BookmarkLike[] = [
      {
        id: 'bm_2',
        episodeId: 'local_ep_1',
        positionMs: 742_000, // 12:22 -> inside 735..752 segment, 2s from highlight at 740s
        note: '15 degree sharpening angle tip',
        createdAt: Date.UTC(2025, 4, 12, 1, 0),
      },
      {
        id: 'bm_1',
        episodeId: 'local_ep_1',
        positionMs: 130_000, // 02:10 -> inside 122..138 segment, 5s from highlight at 125s
        label: 'Great knife advice',
        createdAt: Date.UTC(2025, 4, 12, 0, 30),
      },
    ];

    const correlated = correlateBookmarksWithNote(bookmarks, note);
    assert.equal(correlated.length, 2);
    // Sorted chronologically
    assert.equal(correlated[0].bookmark.id, 'bm_1');
    assert.equal(correlated[0].matchedSegmentIndex, 1);
    assert.ok(correlated[0].contextQuote.includes('cutting knives'));
    assert.ok(correlated[0].contextQuote.includes('whetstone')); // ±18s captures neighbor segment!
    assert.equal(correlated[0].nearestHighlight?.timeSec, 125);
    assert.equal(correlated[0].nearestHighlightDeltaSec, 5);

    assert.equal(correlated[1].bookmark.id, 'bm_2');
    assert.equal(correlated[1].matchedSegmentIndex, 3);
    assert.ok(correlated[1].contextQuote.includes('15 degree angle'));
    assert.equal(correlated[1].nearestHighlight?.timeSec, 740);

    // Renders `## Your Bookmarks` in Obsidian Markdown
    const md = renderEpisodeNoteMarkdown(note, bookmarks);
    assert.ok(md.includes('## Your Bookmarks'));
    assert.ok(md.includes('- **[02:10]** Great knife advice'));
    assert.ok(md.includes('- **[12:22]** 15 degree sharpening angle tip'));
    assert.ok(md.includes('cutting knives'));
  });

  it('indexes bookmarks locally in search WITHOUT ever leaking bookmark labels to /search-rerank', () => {
    const note = makeSampleNote();
    const bookmarksByEpisodeKey: Record<string, BookmarkLike[]> = {
      [note.episodeKey]: [
        {
          id: 'bm_secret',
          positionMs: 130_000,
          note: 'Birthday gift idea for mom SECRET_BOOKMARK_TOKEN',
          createdAt: Date.UTC(2025, 4, 12),
        },
      ],
    };

    const hits = searchNotesLocally([note], 'Birthday gift idea for mom', {
      nowMs: FIXED_NOW_MS,
      bookmarksByEpisodeKey,
    });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].bestTimestampSec, 130);
    assert.equal(hits[0].quoteFromBookmark, true);

    // Ensure buildRerankCandidates strips bookmark-derived quotes completely!
    const candidates = buildRerankCandidates(hits);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].excerpt.includes('SECRET_BOOKMARK_TOKEN'), false);
    assert.equal(candidates[0].excerpt.includes('Birthday gift'), false);
  });
});

describe('Temporal Query Parser & Local BM25 + Hybrid LLM Search', () => {
  it('parses natural-language temporal phrases accurately', () => {
    const lastYear = parseTemporalQuery(
      'the podcast that mentioned cutting knives some time last year',
      FIXED_NOW_MS
    );
    assert.equal(lastYear.cleanedQuery, 'cutting knives');
    assert.equal(lastYear.dateRange?.startIso, '2025-01-01T00:00:00.000Z');
    assert.equal(lastYear.dateRange?.endIso, '2025-12-31T23:59:59.999Z');

    const in2025 = parseTemporalQuery('bitcoin lightning wallets in 2025', FIXED_NOW_MS);
    assert.equal(in2025.dateRange?.startIso, '2025-01-01T00:00:00.000Z');
    assert.equal(in2025.cleanedQuery, 'bitcoin lightning wallets');

    const sixMonths = parseTemporalQuery('coffee grinders 6 months ago', FIXED_NOW_MS);
    assert.ok(sixMonths.dateRange?.startMs);
    assert.ok(sixMonths.dateRange?.endMs);
    assert.equal(sixMonths.cleanedQuery, 'coffee grinders');

    const jan2025 = parseTemporalQuery('rust async runtime in January 2025', FIXED_NOW_MS);
    assert.equal(jan2025.dateRange?.startIso, '2025-01-01T00:00:00.000Z');
    assert.equal(jan2025.dateRange?.endIso, '2025-01-31T23:59:59.999Z');

    const plain = parseTemporalQuery('whetstone sharpening', FIXED_NOW_MS);
    assert.equal(plain.dateRange, undefined);
    assert.equal(plain.cleanedQuery, 'whetstone sharpening');
  });

  it('ranks the 2025 cutting knives episode #1 for natural-language temporal query 100% offline', () => {
    const knives2025 = makeSampleNote();
    const knives2026 = makeSampleNote({
      episodeGuid: 'ep-2026-knives-newer',
      podcastTitle: 'Modern Kitchen',
      episodeTitle: 'Budget Cutting Boards',
      publishedAt: Date.UTC(2026, 2, 1),
      listenedAt: Date.UTC(2026, 2, 2),
      summary: 'Comparing maple and walnut cutting boards with a brief mention of a knife.',
      highlights: [{ timeSec: 40, text: 'End-grain wood preserves knife edges' }],
      transcript: [
        { startSec: 38, endSec: 50, text: 'A good wooden board keeps your knife sharp.' },
      ],
    });
    const unrelated2025 = makeSampleNote({
      episodeGuid: 'ep-2025-space',
      podcastTitle: 'Orbital Mechanics',
      episodeTitle: 'Mars Lander Parachutes',
      publishedAt: Date.UTC(2025, 6, 1),
      listenedAt: Date.UTC(2025, 6, 2),
      summary: 'Supersonic parachutes and Mars atmospheric entry physics.',
      highlights: [{ timeSec: 90, text: 'Thin Martian atmosphere demands huge canopies' }],
      transcript: [
        { startSec: 88, endSec: 105, text: 'Landing heavy payloads on Mars is hard.' },
      ],
      booksAndTools: [],
      peopleAndOrgs: [],
      figuresAndQuotes: [],
      tags: ['space'],
    });

    const hits = searchNotesLocally(
      [unrelated2025, knives2026, knives2025],
      'the podcast that mentioned cutting knives some time last year',
      { nowMs: FIXED_NOW_MS }
    );

    assert.ok(hits.length >= 1);
    assert.equal(hits[0].note.episodeKey, knives2025.episodeKey);
    assert.equal(hits[0].matchedDateRange, true);
    assert.ok(hits[0].bestTimestampSec !== undefined);
    assert.ok(hits[0].matchedQuote);
  });

  it('runs 2-stage privacy-preserving LLM search sending ONLY query+nowIso then compact candidates', async () => {
    const knives2025 = makeSampleNote();
    const tech2025 = makeSampleNote({
      episodeGuid: 'ep-2025-blades-servers',
      podcastTitle: 'SysAdmin Weekly',
      episodeTitle: 'Blade Servers & Datacenter Cooling',
      publishedAt: Date.UTC(2025, 8, 1),
      listenedAt: Date.UTC(2025, 8, 2),
      summary: 'Comparing blade servers and liquid cooling.',
      highlights: [],
      booksAndTools: [],
      peopleAndOrgs: [],
      figuresAndQuotes: [],
      transcript: [{ startSec: 20, endSec: 40, text: 'Modern blade servers run hot.' }],
    });

    const calls: Array<{ url: string; body: Record<string, unknown>; auth?: string }> = [];
    const mockFetch = makeMockFetch((url, init) => {
      const body = init?.body ? JSON.parse(init.body) : {};
      calls.push({ url, body, auth: init?.headers?.Authorization });

      if (url.endsWith('/search-expand')) {
        return {
          status: 200,
          body: {
            keywords: ['cutting knives', 'chef knife', 'gyuto'],
            synonyms: ['kitchen blades', 'whetstone'],
            entities: ['Kenji Lopez-Alt'],
            dateRange: {
              startIso: '2025-01-01T00:00:00.000Z',
              endIso: '2025-12-31T23:59:59.999Z',
              label: '2025',
            },
            intentSummary: 'Looking for a 2025 episode discussing kitchen cutting knives.',
            costMicros: 300,
            balanceMicros: 1_999_700,
          },
        };
      }
      if (url.endsWith('/search-rerank')) {
        return {
          status: 200,
          body: {
            answer:
              'You listened to Culinary Craft Podcast ("Mastering Japanese Kitchen Blades") in May 2025, where the guest recommended starting with a sharp 8-inch high-carbon chef knife.',
            ranked: [
              {
                episodeKey: knives2025.episodeKey,
                relevanceScore: 0.98,
                matchReason: 'Directly discussed high-carbon cutting knives in May 2025',
                bestTimestampSec: 122,
                matchedQuote:
                  'People underestimate how much good cutting knives change how you enjoy cooking every evening.',
              },
            ],
            costMicros: 300,
            balanceMicros: 1_999_400,
          },
        };
      }
      return { status: 404, body: { error: 'unexpected route' } };
    });

    const result = await searchNotesHybridPure({
      notes: [tech2025, knives2025],
      query: 'the podcast that mentioned cutting knives some time last year',
      nowMs: FIXED_NOW_MS,
      useAi: true,
      creditKey: SAMPLE_CREDIT_KEY,
      hasCredits: true,
      fetchImpl: mockFetch,
    });

    assert.equal(result.mode, 'ai_enhanced');
    assert.equal(calls.length, 2);
    // Stage 2a privacy check: ONLY `{ query, nowIso }` sent!
    assert.deepEqual(Object.keys(calls[0].body).sort(), ['nowIso', 'query']);
    assert.equal(calls[0].auth, `Bearer ${SAMPLE_CREDIT_KEY}`);
    // Stage 2b privacy check: ONLY `{ query, candidates }` sent with compact excerpts!
    assert.deepEqual(Object.keys(calls[1].body).sort(), ['candidates', 'query']);
    assert.ok(result.aiAnswer?.includes('Culinary Craft Podcast'));
    assert.equal(result.hits[0].note.episodeKey, knives2025.episodeKey);
    assert.equal(result.hits[0].bestTimestampSec, 122);
    assert.equal(result.hits[0].source, 'ai_rerank');
    assert.equal(result.updatedBalanceMicros, 1_999_400);
    assert.equal(result.totalCostMicros, 600);
  });

  it('degrades gracefully to local search at $0.00 balance (0 network calls) or on server error', async () => {
    const knives2025 = makeSampleNote();
    let networkCalled = false;
    const failingFetch = makeMockFetch(() => {
      networkCalled = true;
      return { status: 500, body: { error: 'Provider down' } };
    });

    // At $0.00 balance -> ZERO network calls, local search still works forever!
    const zeroResult = await searchNotesHybridPure({
      notes: [knives2025],
      query: 'cutting knives last year',
      nowMs: FIXED_NOW_MS,
      useAi: true,
      creditKey: SAMPLE_CREDIT_KEY,
      hasCredits: false,
      fetchImpl: failingFetch,
    });
    assert.equal(networkCalled, false);
    assert.equal(zeroResult.mode, 'local');
    assert.equal(zeroResult.hits.length, 1);

    // Server error with active credits -> gracefully returns local hits
    const degraded = await searchNotesHybridPure({
      notes: [knives2025],
      query: 'cutting knives last year',
      nowMs: FIXED_NOW_MS,
      useAi: true,
      creditKey: SAMPLE_CREDIT_KEY,
      hasCredits: true,
      fetchImpl: failingFetch,
    });
    assert.equal(networkCalled, true);
    assert.equal(degraded.mode, 'local');
    assert.equal(degraded.hits.length, 1);
    assert.ok(degraded.degradedReason);
  });
});

describe('Permanent Ownership at $0 Balance, Private-Feed Protection & Credits API', () => {
  it('blocks new server queueing at $0.00 without queueing silently, and keeps existing notes usable', () => {
    const emptyWallet: NotesWalletState = {
      ...EMPTY_NOTES_WALLET,
      creditKey: SAMPLE_CREDIT_KEY,
      balanceMicros: 0,
      balanceUsd: 0,
    };
    const fundedWallet: NotesWalletState = {
      ...emptyWallet,
      balanceMicros: 5 * MICROS_PER_USD,
      balanceUsd: 5,
    };

    assert.equal(hasUsableCredits(emptyWallet), false);
    assert.equal(canQueueNewNoteJob(emptyWallet), false);
    assert.equal(hasUsableCredits(fundedWallet), true);
    assert.equal(canQueueNewNoteJob(fundedWallet), true);

    const autoOn = { ...DEFAULT_NOTES_PREFERENCES, autoCaptureListened: true };
    const atZero = shouldAutoQueueEpisodeForNotes({
      wallet: emptyWallet,
      preferences: autoOn,
      feedUrl: 'https://feeds.example.com/public.xml',
      mediaUrl: 'https://cdn.example.com/ep.mp3',
    });
    assert.deepEqual(atZero, { action: 'skip', reason: 'insufficient_credits' });

    const funded = shouldAutoQueueEpisodeForNotes({
      wallet: fundedWallet,
      preferences: autoOn,
      feedUrl: 'https://feeds.example.com/public.xml',
      mediaUrl: 'https://cdn.example.com/ep.mp3',
    });
    assert.equal(funded.action, 'queue_now');

    // Existing ready note remains 100% readable, searchable, and exportable even at $0.00!
    const existingNote = makeSampleNote();
    assert.ok(generateObsidianMarkdown(existingNote).includes('## TL;DR'));
    assert.equal(searchNotesLocally([existingNote], 'whetstone').length, 1);
  });

  it('strictly blocks private, authenticated, query-token, and imported local feeds', () => {
    const fundedWallet: NotesWalletState = {
      ...EMPTY_NOTES_WALLET,
      creditKey: SAMPLE_CREDIT_KEY,
      balanceMicros: 5 * MICROS_PER_USD,
      balanceUsd: 5,
    };

    assert.equal(
      isPrivateEpisodeForNotes({
        feedUrl: 'https://feeds.example.com/public.xml',
        mediaUrl: 'https://cdn.example.com/audio.mp3',
      }),
      false
    );
    assert.equal(
      isPrivateEpisodeForNotes({
        feedUrl: 'https://www.patreon.com/rss/creator?auth=secret_token_xyz',
        mediaUrl: 'https://cdn.example.com/audio.mp3',
      }),
      true
    );
    assert.equal(
      isPrivateEpisodeForNotes({
        feedUrl: 'https://feeds.example.com/private.xml',
        hasPassword: true,
      }),
      true
    );
    assert.equal(
      isPrivateEpisodeForNotes({
        feedUrl: 'https://alice:pw@feeds.example.com/private.xml',
      }),
      true
    );
    assert.equal(
      isPrivateEpisodeForNotes({
        feedUrl: 'https://feeds.example.com/public.xml',
        mediaUrl: 'https://cdn.example.com/ep.mp3?token=private_member_sig',
      }),
      true
    );
    assert.equal(
      isPrivateEpisodeForNotes({
        feedUrl: 'local://imported-media',
        isImportedMedia: true,
      }),
      true
    );

    const decision = shouldAutoQueueEpisodeForNotes({
      wallet: fundedWallet,
      preferences: DEFAULT_NOTES_PREFERENCES,
      feedUrl: 'https://www.patreon.com/rss/creator?auth=secret_token_xyz',
      mediaUrl: 'https://cdn.example.com/ep.mp3',
    });
    assert.equal(decision.action, 'skip');
    assert.equal(decision.reason, 'private_feed');
  });

  it('exercises wallet, Lightning top-up, backfill estimate, dedup lookup, queue, job poll, and 402 errors', async () => {
    assert.equal(DEFAULT_NOTES_API_URL, 'https://spruceapp.fm/api/notes');
    assert.equal(getNotesApiUrl(), DEFAULT_NOTES_API_URL);
    assert.equal(isValidCreditKey(SAMPLE_CREDIT_KEY), true);
    assert.equal(isValidCreditKey('bad_key'), false);
    assert.equal(formatUsdFromMicros(4_820_000), '$4.82');

    const epKey = computeEpisodeKey({
      feedUrl: 'https://feeds.example.com/tech.xml',
      guid: 'ep-99',
    });

    const mockFetch = makeMockFetch((url) => {
      if (url.endsWith('/health')) {
        return {
          status: 200,
          body: {
            ok: true,
            btcpayConfigured: true,
            sttProviders: ['deepinfra', 'fireworks'],
            llmProviders: ['deepinfra', 'fireworks'],
            pricing: {
              marginPct: 50,
              marginMultiplier: 2.0,
              estPerHourAudioMicros: 28_000,
              estTranscriptOnlyMicros: 4_000,
              cacheHitMicros: 1_000,
              estSearchMicros: 600,
              topupPacksUsd: [2, 5, 10, 25],
            },
          },
        };
      }
      if (url.endsWith('/wallet/create')) {
        return {
          status: 201,
          body: { creditKey: SAMPLE_CREDIT_KEY, balanceMicros: 0, balanceUsd: 0 },
        };
      }
      if (url.endsWith('/wallet/balance')) {
        return {
          status: 200,
          body: { balanceMicros: 5_000_000, balanceUsd: 5, pricing: DEFAULT_NOTES_PRICING },
        };
      }
      if (url.endsWith('/topup/invoice')) {
        return {
          status: 201,
          body: {
            invoiceId: 'InvTopup123456',
            bolt11: SAMPLE_BOLT11,
            amountSats: 5200,
            amountUsd: 5,
            expiresAtMs: FIXED_NOW_MS + 900_000,
            checkoutLink: 'https://btcpay.example.test/i/InvTopup123456',
          },
        };
      }
      if (url.endsWith('/topup/status/InvTopup123456')) {
        return {
          status: 200,
          body: {
            status: 'Settled',
            settled: true,
            credited: true,
            amountUsd: 5,
            amountMicros: 5_000_000,
            balanceMicros: 5_000_000,
            balanceUsd: 5,
          },
        };
      }
      if (url.endsWith('/estimate-backfill')) {
        return {
          status: 200,
          body: {
            totalEstimatedMicros: 29_000,
            totalEstimatedUsd: 0.029,
            cachedCount: 1,
            freshCount: 1,
            perEpisode: [
              { episodeKey: epKey, cached: true, estimatedMicros: 1_000 },
              { episodeKey: 'b'.repeat(64), cached: false, estimatedMicros: 28_000 },
            ],
          },
        };
      }
      if (url.endsWith('/lookup')) {
        return { status: 404, body: { status: 'miss', episodeKey: epKey } };
      }
      if (url.endsWith('/queue')) {
        return {
          status: 202,
          body: {
            status: 'queued',
            jobId: 'job_abc123',
            episodeKey: epKey,
            provider: 'deepinfra',
            estimatedMicros: 28_000,
          },
        };
      }
      if (url.endsWith('/jobs/job_abc123')) {
        return {
          status: 200,
          body: {
            jobId: 'job_abc123',
            episodeKey: epKey,
            status: 'ready',
            provider: 'deepinfra',
            costMicros: 27_500,
            balanceMicros: 4_972_500,
            note: {
              episodeKey: epKey,
              summary: 'DeepSeek 4.1 real-time summary.',
              highlights: [{ timeSec: 45, text: 'Key takeaway' }],
              booksAndTools: ['SQLite'],
              peopleAndOrgs: ['Dan'],
              links: [],
              figuresAndQuotes: [],
              tags: ['tech'],
              transcript: [{ startSec: 0, endSec: 12, text: 'Hello listeners.' }],
            },
          },
        };
      }
      return { status: 404, body: { error: 'not found' } };
    });

    const health = await checkNotesHealthApi(undefined, mockFetch);
    assert.equal(health.btcpayConfigured, true);
    assert.equal(health.pricing.estPerHourAudioUsd, 0.028);
    assert.equal(health.pricing.cacheHitUsd, 0.001);

    const createdWallet = await createNotesWalletApi(undefined, mockFetch);
    assert.equal(createdWallet.creditKey, SAMPLE_CREDIT_KEY);

    const inv = await createTopupInvoiceApi({
      creditKey: SAMPLE_CREDIT_KEY,
      amountUsd: 5,
      fetchImpl: mockFetch,
    });
    assert.equal(inv.invoiceId, 'InvTopup123456');
    assert.equal(inv.amountSats, 5200);

    const topupStatus = await pollTopupInvoiceStatusApi({
      invoiceId: inv.invoiceId,
      creditKey: SAMPLE_CREDIT_KEY,
      fetchImpl: mockFetch,
    });
    assert.equal(topupStatus.settled, true);
    assert.equal(topupStatus.balanceMicros, 5_000_000);

    const bal = await getNotesWalletBalanceApi(SAMPLE_CREDIT_KEY, undefined, mockFetch);
    assert.equal(bal.balanceUsd, 5);

    const backfillEst = await estimateBackfillApi({
      episodes: [
        { episodeKey: epKey, durationSec: 3600 },
        { episodeKey: 'b'.repeat(64), durationSec: 3600 },
      ],
      creditKey: SAMPLE_CREDIT_KEY,
      fetchImpl: mockFetch,
    });
    assert.equal(backfillEst.cachedCount, 1);
    assert.equal(backfillEst.freshCount, 1);
    assert.equal(backfillEst.totalEstimatedMicros, 29_000);

    // Offline local backfill fallback works too
    const localEst = estimateBackfillLocally([
      { episodeKey: epKey, durationSec: 3600, hasTranscriptUrl: false },
    ]);
    assert.equal(localEst.source, 'local_estimate');
    assert.ok(localEst.totalEstimatedMicros > 0);

    const miss = await lookupEpisodeNoteApi({
      episodeKey: epKey,
      creditKey: SAMPLE_CREDIT_KEY,
      fetchImpl: mockFetch,
    });
    assert.equal(miss.status, 'miss');

    const queued = await queueEpisodeNoteApi({
      creditKey: SAMPLE_CREDIT_KEY,
      payload: {
        episodeKey: epKey,
        mediaUrl: 'https://cdn.example.com/ep99.mp3',
        podcastTitle: 'Tech Show',
        episodeTitle: 'Episode 99',
        durationSec: 3600,
      },
      fetchImpl: mockFetch,
    });
    assert.equal(queued.status, 'queued');
    assert.equal(queued.jobId, 'job_abc123');

    const polled = await pollNoteJobApi({
      jobId: 'job_abc123',
      creditKey: SAMPLE_CREDIT_KEY,
      fetchImpl: mockFetch,
    });
    assert.equal(polled.status, 'ready');
    assert.equal(polled.balanceMicros, 4_972_500);
    assert.ok(polled.note);

    const stub = createLocalEpisodeNoteStub({
      podcastTitle: 'Tech Show',
      episodeTitle: 'Episode 99',
      feedUrl: 'https://feeds.example.com/tech.xml',
      episodeGuid: 'ep-99',
      mediaUrl: 'https://cdn.example.com/ep99.mp3',
    });
    const merged = applyServerNoteToLocal(stub, polled.note!);
    assert.equal(merged.status, 'ready');
    assert.ok(merged.notesMarkdown.includes('DeepSeek 4.1 real-time summary.'));

    // Verify 402 INSUFFICIENT_CREDITS error mapping
    const depletedFetch = makeMockFetch(() => ({
      status: 402,
      body: {
        error: 'INSUFFICIENT_CREDITS',
        balanceMicros: 0,
        requiredMicros: 28_000,
      },
    }));
    await assert.rejects(
      () =>
        queueEpisodeNoteApi({
          creditKey: SAMPLE_CREDIT_KEY,
          payload: {
            episodeKey: epKey,
            mediaUrl: 'https://cdn.example.com/ep99.mp3',
            podcastTitle: 'Tech Show',
            episodeTitle: 'Episode 99',
          },
          fetchImpl: depletedFetch,
        }),
      (err: unknown) => {
        assert.ok(err instanceof NotesApiError);
        assert.equal(err.code, 'INSUFFICIENT_CREDITS');
        assert.equal(err.balanceMicros, 0);
        assert.equal(err.requiredMicros, 28_000);
        return true;
      }
    );
  });

  it('normalizes object provider metadata `{ stt, llm }` on cached episode payloads', () => {
    const normalized = normalizeServerNotePayload({
      episodeKey: 'a'.repeat(64),
      summary: 'Cached episode summary',
      provider: {
        stt: 'deepinfra',
        llm: 'fireworks',
        llmModel: 'accounts/fireworks/models/deepseek-v4p1-flash',
      },
    });
    assert.equal(normalized.provider, 'deepinfra+fireworks');
  });
});

describe('Multi-Facet Guest + Topics + AI Audio Clips Search (#96)', () => {
  const calleQuery =
    'give me all the podcasts i listened to that "calle" was on and all the topics covered and give me clips of the audio for the times he talked about AI';

  const calleShow1 = makeSampleNote({
    episodeGuid: 'ep-calle-cashu-ai',
    podcastTitle: 'Citadel Dispatch',
    episodeTitle: 'Cashu Ecash, Privacy & AI Agents with Calle',
    durationSec: 4200,
    peopleAndOrgs: ['Calle', 'Matt Odell'],
    booksAndTools: ['Cashu', 'Nostr', 'L402'],
    tags: ['ecash', 'bitcoin', 'ai', 'privacy'],
    summary:
      'Calle discusses Chaumian ecash mints, Cashu protocol updates, and how AI agents can pay for inference anonymously with ecash tokens.',
    highlights: [
      { timeSec: 610, text: 'Why Chaumian ecash enables private micro-payments' },
      { timeSec: 1810, text: 'AI agents paying for API calls using Cashu bearer tokens' },
    ],
    transcript: [
      {
        startSec: 600,
        endSec: 620,
        speaker: 'Calle',
        text: 'I said earlier that sitting in a chair waiting for on-chain fees is not practical for micro-payments.',
      },
      {
        startSec: 1802,
        endSec: 1814,
        speaker: 'Matt',
        text: 'What about autonomous software and machine-to-machine payments?',
      },
      {
        startSec: 1814,
        endSec: 1835,
        speaker: 'Calle',
        text: 'With AI agents, an autonomous model can hold Cashu ecash tokens and pay for LLM calls with zero accounts.',
      },
      {
        startSec: 1835,
        endSec: 1852,
        speaker: 'Calle',
        text: 'That lets AI tools purchase compute per request without credit cards or KYC.',
      },
    ],
  });

  const calleShow2 = makeSampleNote({
    episodeGuid: 'ep-calle-nostr',
    podcastTitle: 'Rabbit Hole Recap',
    episodeTitle: 'Lightning & Nostr Zaps with Calle',
    durationSec: 2800,
    peopleAndOrgs: ['Calle'],
    booksAndTools: ['Nostr', 'Lightning Network'],
    tags: ['lightning', 'nostr'],
    summary: 'Calle explains Nostr zaps, wallet interoperability, and offline ecash.',
    highlights: [{ timeSec: 400, text: 'Nostr zaps and Lightning UX improvements' }],
    transcript: [
      {
        startSec: 390,
        endSec: 412,
        speaker: 'Calle',
        text: 'Lightning wallets and Nostr make value-for-value native on the web.',
      },
    ],
  });

  const otherAiShow = makeSampleNote({
    episodeGuid: 'ep-other-ai-only',
    podcastTitle: 'AI Engineering Weekly',
    episodeTitle: 'Transformer Inference Optimization',
    durationSec: 3000,
    peopleAndOrgs: ['Jane Doe'],
    booksAndTools: ['vLLM'],
    tags: ['ai', 'transformers'],
    summary: 'Deep dive into KV cache quantization for AI models.',
    highlights: [{ timeSec: 200, text: 'Quantizing KV caches for faster LLM decoding' }],
    transcript: [
      {
        startSec: 195,
        endSec: 220,
        speaker: 'Jane',
        text: 'AI inference throughput doubles with FP8 KV cache compression.',
      },
    ],
  });

  it('parses multi-facet guest + topics + AI clips query locally and filters out non-matching podcasts', () => {
    const intent = parseNaturalSearchIntent(calleQuery, FIXED_NOW_MS);
    assert.ok(intent.guestFilters.some((g) => g.toLowerCase() === 'calle'));
    assert.ok(intent.topicFilters.some((t) => t.toLowerCase() === 'ai'));
    assert.equal(intent.wantsTopics, true);
    assert.equal(intent.wantsClips, true);

    // Word-boundary check: "ai" MUST NOT match "said" or "chair"!
    assert.equal(matchesTermInText('I said sitting in a chair is fine.', 'ai'), false);
    assert.equal(matchesTermInText('AI agents use ecash tokens.', 'ai'), true);

    // Offline local search strictly scopes to Calle's 2 episodes (excludes otherAiShow)
    const hits = searchNotesLocally([otherAiShow, calleShow2, calleShow1], calleQuery, {
      nowMs: FIXED_NOW_MS,
    });
    assert.equal(hits.length, 2);
    assert.equal(hits[0].note.episodeKey, calleShow1.episodeKey);
    assert.equal(
      hits.some((h) => h.note.episodeKey === otherAiShow.episodeKey),
      false
    );

    // Topics extracted per episode
    assert.ok(hits[0].topicsCovered?.includes('AI'));
    assert.ok(hits[0].topicsCovered?.includes('Ecash'));
    assert.ok(extractNoteTopicsCovered(calleShow2).includes('Nostr'));

    // Exact AI audio clip extracted around 1802..1852, NOT around 600 ("said"/"chair")!
    assert.ok(hits[0].clips && hits[0].clips.length >= 1);
    const clip = hits[0].clips![0];
    assert.ok(clip.startSec >= 1800 && clip.startSec <= 1815);
    assert.ok(clip.endSec >= 1835 && clip.endSec <= 1860);
    assert.ok(clip.quote.includes('AI agents'));

    // Direct transcript slice extraction test
    const extracted = extractMatchingTranscriptSlices(calleShow1, ['AI']);
    assert.equal(extracted.slices.length, 1);
    assert.ok(extracted.slices[0].text.length <= 400);
  });

  it('clamps hallucinated or oversized clips strictly to [0..durationSec] and <= 180s', () => {
    assert.equal(validateClipWindow(200, 100), null);
    assert.equal(validateClipWindow(5000, 5050, 3600), null);
    assert.deepEqual(validateClipWindow(100, 999, 3600), { startSec: 100, endSec: 280 });
    assert.deepEqual(validateClipWindow(-5, 40, 3600), { startSec: 0, endSec: 40 });

    const sanitized = sanitizeAudioClips(
      [
        { startSec: 1810, endSec: 2500, title: 'Too long clip', quote: 'Clamped to 180s' },
        { startSec: 300, endSec: 250, title: 'Reversed invalid', quote: 'Should drop' },
        { startSec: 9999, endSec: 10050, title: 'Past duration', quote: 'Should drop' },
      ],
      4200
    );
    assert.equal(sanitized.length, 1);
    assert.equal(sanitized[0].startSec, 1810);
    assert.equal(sanitized[0].endSec, 1990); // strictly 180s cap
  });

  it('runs Stage-2 hybrid search sending bounded transcriptSlices and merging topicsCovered + clamped clips', async () => {
    let rerankPayload: Record<string, unknown> | null = null;
    const mockFetch = makeMockFetch((url, init) => {
      if (url.endsWith('/search-expand')) {
        return {
          status: 200,
          body: {
            keywords: ['calle', 'ai', 'cashu'],
            synonyms: ['artificial intelligence', 'llm', 'agents'],
            entities: ['Calle'],
            guestFilters: ['calle'],
            topicFilters: ['AI', 'LLM'],
            wantsTopics: true,
            wantsClips: true,
            intentSummary: 'Find podcasts featuring Calle, topics covered, and AI audio clips.',
            costMicros: 300,
            balanceMicros: 4_999_700,
          },
        };
      }
      if (url.endsWith('/search-rerank')) {
        rerankPayload = init?.body ? JSON.parse(init.body) : null;
        return {
          status: 200,
          body: {
            answer:
              'Calle appeared on Citadel Dispatch and Rabbit Hole Recap, covering Ecash, Privacy, Lightning, Nostr, and AI agents.',
            allTopicsCovered: ['Ecash', 'AI Agents', 'Privacy', 'Lightning', 'Nostr'],
            ranked: [
              {
                episodeKey: calleShow1.episodeKey,
                relevanceScore: 0.99,
                matchReason: 'Calle discussed AI agents using Cashu ecash',
                topicsCovered: ['Ecash', 'AI Agents', 'Privacy'],
                bestTimestampSec: 1814,
                matchedQuote:
                  'With AI agents, an autonomous model can hold Cashu ecash tokens.',
                clips: [
                  {
                    startSec: 1810,
                    endSec: 2400, // Deliberately > 180s to verify client-side safety clamp!
                    title: 'Calle on AI Agents & Cashu',
                    quote: 'An autonomous model can hold Cashu ecash tokens and pay for LLM calls.',
                  },
                ],
              },
              {
                episodeKey: calleShow2.episodeKey,
                relevanceScore: 0.82,
                matchReason: 'Calle appeared discussing Lightning & Nostr',
                topicsCovered: ['Lightning', 'Nostr'],
                clips: [],
              },
            ],
            costMicros: 400,
            balanceMicros: 4_999_300,
          },
        };
      }
      return { status: 404, body: { error: 'unexpected' } };
    });

    const result = await searchNotesHybridPure({
      notes: [otherAiShow, calleShow2, calleShow1],
      query: calleQuery,
      nowMs: FIXED_NOW_MS,
      useAi: true,
      creditKey: SAMPLE_CREDIT_KEY,
      hasCredits: true,
      fetchImpl: mockFetch,
    });

    assert.equal(result.mode, 'ai_enhanced');
    assert.equal(result.wantsTopics, true);
    assert.equal(result.wantsClips, true);
    assert.deepEqual(result.allTopicsCovered, [
      'Ecash',
      'AI Agents',
      'Privacy',
      'Lightning',
      'Nostr',
    ]);
    assert.equal(result.hits.length, 2);
    assert.equal(result.hits[0].clips?.length, 1);
    assert.equal(result.hits[0].clips![0].startSec, 1810);
    assert.equal(result.hits[0].clips![0].endSec, 1990); // Clamped to <= 180s!

    // Verify bounded candidate payload sent to `/search-rerank`
    assert.ok(rerankPayload);
    const cands = (rerankPayload as { candidates: Array<Record<string, unknown>> }).candidates;
    assert.equal(cands.length, 2);
    const firstCand = cands.find((c) => c.episodeKey === calleShow1.episodeKey);
    assert.ok(firstCand);
    assert.equal(firstCand.durationSec, 4200);
    assert.ok(Array.isArray(firstCand.transcriptSlices));
    assert.ok((firstCand.transcriptSlices as unknown[]).length >= 1);
  });
});

describe('Review #115 Regressions (Date-Only Queries, 402 Balance, 503 QUEUE_BUSY, Filename Collision)', () => {
  it('handles date-only queries ("last year", "in 2025") with empty cleanedQuery and strict date filtering', () => {
    const parsedLastYear = parseTemporalQuery('last year', FIXED_NOW_MS);
    assert.equal(parsedLastYear.cleanedQuery, '');
    assert.equal(parsedLastYear.dateRange?.startIso, '2025-01-01T00:00:00.000Z');
    assert.equal(parsedLastYear.dateRange?.endIso, '2025-12-31T23:59:59.999Z');

    const note2025 = makeSampleNote({
      episodeGuid: 'ep-date-2025',
      publishedAt: Date.UTC(2025, 5, 1),
      listenedAt: Date.UTC(2025, 5, 2),
    });
    const note2026 = makeSampleNote({
      episodeGuid: 'ep-date-2026',
      publishedAt: Date.UTC(2026, 2, 1),
      listenedAt: Date.UTC(2026, 2, 2),
    });

    const hits = searchNotesLocally([note2026, note2025], 'last year', {
      nowMs: FIXED_NOW_MS,
    });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].note.episodeKey, note2025.episodeKey);
    assert.equal(hits[0].matchedDateRange, true);
  });

  it('propagates exact 402 balanceMicros in searchNotesHybridPure on /search-expand and /search-rerank', async () => {
    const note = makeSampleNote();

    // 402 on /search-expand carrying non-zero dust balance (e.g. 150 micros left)
    const expand402Fetch = makeMockFetch(() => ({
      status: 402,
      body: {
        error: 'INSUFFICIENT_CREDITS',
        balanceMicros: 150,
        requiredMicros: 600,
      },
    }));

    const res1 = await searchNotesHybridPure({
      notes: [note],
      query: 'cutting knives',
      nowMs: FIXED_NOW_MS,
      useAi: true,
      creditKey: SAMPLE_CREDIT_KEY,
      hasCredits: true,
      fetchImpl: expand402Fetch,
    });
    assert.equal(res1.mode, 'local');
    assert.equal(res1.updatedBalanceMicros, 150);
    assert.equal(res1.updatedBalanceUsd, 0.00015);
    assert.equal(res1.hits.length, 1);

    // 402 on /search-rerank carrying updated 200 micros
    const rerank402Fetch = makeMockFetch((url) => {
      if (url.endsWith('/search-expand')) {
        return {
          status: 200,
          body: {
            keywords: ['knives'],
            synonyms: [],
            entities: [],
            costMicros: 300,
            balanceMicros: 500,
          },
        };
      }
      return {
        status: 402,
        body: {
          error: 'INSUFFICIENT_CREDITS',
          balanceMicros: 200,
          requiredMicros: 400,
        },
      };
    });

    const res2 = await searchNotesHybridPure({
      notes: [note],
      query: 'cutting knives',
      nowMs: FIXED_NOW_MS,
      useAi: true,
      creditKey: SAMPLE_CREDIT_KEY,
      hasCredits: true,
      fetchImpl: rerank402Fetch,
    });
    assert.equal(res2.mode, 'ai_expanded_local');
    assert.equal(res2.updatedBalanceMicros, 200);
    assert.equal(res2.updatedBalanceUsd, 0.0002);
  });

  it('maps transient 503 QUEUE_BUSY to SERVER_ERROR (preserving Retry-After) while keeping *_NOT_CONFIGURED as NOT_CONFIGURED', async () => {
    const epKey = computeEpisodeKey({
      feedUrl: 'https://feeds.example.com/busy.xml',
      guid: 'ep-busy',
    });

    const busyFetch = makeMockFetch(() => ({
      status: 503,
      headers: { 'retry-after': '12' },
      body: { error: 'QUEUE_BUSY', message: 'Queue full, retry shortly.' },
    }));
    await assert.rejects(
      () =>
        queueEpisodeNoteApi({
          creditKey: SAMPLE_CREDIT_KEY,
          payload: {
            episodeKey: epKey,
            mediaUrl: 'https://cdn.example.com/busy.mp3',
            podcastTitle: 'Show',
            episodeTitle: 'Busy Ep',
          },
          fetchImpl: busyFetch,
        }),
      (err: unknown) => {
        assert.ok(err instanceof NotesApiError);
        assert.equal(err.code, 'SERVER_ERROR');
        assert.equal(err.statusCode, 503);
        assert.equal(err.retryAfterSec, 12);
        return true;
      }
    );

    const notConfFetch = makeMockFetch(() => ({
      status: 503,
      body: { error: 'BTCPAY_NOT_CONFIGURED', message: 'BTCPay not configured yet.' },
    }));
    await assert.rejects(
      () =>
        createTopupInvoiceApi({
          creditKey: SAMPLE_CREDIT_KEY,
          amountUsd: 5,
          fetchImpl: notConfFetch,
        }),
      (err: unknown) => {
        assert.ok(err instanceof NotesApiError);
        assert.equal(err.code, 'NOT_CONFIGURED');
        return true;
      }
    );
  });

  it('prevents Obsidian filename collisions for distinct episodes sharing identical date, show & title', () => {
    const base = buildObsidianFilename({
      podcastTitle: 'Daily News',
      episodeTitle: 'Morning Update',
      publishedAt: Date.UTC(2025, 4, 10),
      episodeKey: 'a'.repeat(64),
    });
    const epAKey = 'a'.repeat(64);
    const epBKey = 'b'.repeat(64);

    // Same episode owns the base filename -> keeps exact filename
    assert.equal(
      resolveUniqueObsidianFilename(base, epAKey, `---\nepisode_key: "${epAKey}"\n---`),
      base
    );

    // Different episode already occupies base filename -> gets deterministic suffix instead of overwriting!
    const collided = resolveUniqueObsidianFilename(
      base,
      epBKey,
      `---\nepisode_key: "${epAKey}"\n---`
    );
    assert.notEqual(collided, base);
    assert.equal(collided.endsWith(` (${epBKey.slice(0, 6)}).md`), true);

    // Verify applyServerNoteToLocal does NOT preassign localMdFilename before disk collision check
    const stub = createLocalEpisodeNoteStub({
      podcastTitle: 'Daily News',
      episodeTitle: 'Morning Update',
      feedUrl: 'https://feeds.example.com/news.xml',
      episodeGuid: 'guid-2',
      mediaUrl: 'https://cdn.example.com/news2.mp3',
    });
    const merged = applyServerNoteToLocal(stub, {
      episodeKey: stub.episodeKey,
      summary: 'Summary',
      highlights: [],
      booksAndTools: [],
      peopleAndOrgs: [],
      links: [],
      figuresAndQuotes: [],
      tags: [],
      transcript: [],
      notesMarkdown: '',
    });
    assert.equal(merged.localMdFilename, undefined);
  });
});

describe('Podcast Transcription Exclusions (#133)', () => {
  it('canonicalizes and matches excluded podcast feed URLs across casing, trailing slashes, and query params', () => {
    const normalized = normalizeExcludedFeedUrls([
      'HTTPS://Feeds.Example.COM/ShowA.xml/',
      'https://feeds.example.com/ShowA.xml?utm_source=test#top',
      'https://feeds.example.com/show-b.xml',
      '   ',
      42,
    ]);
    assert.deepEqual(normalized, [
      'https://feeds.example.com/ShowA.xml',
      'https://feeds.example.com/show-b.xml',
    ]);

    assert.equal(
      isPodcastExcludedFromNotes('https://FEEDS.EXAMPLE.COM/ShowA.xml/', normalized),
      true
    );
    assert.equal(
      isPodcastExcludedFromNotes('https://feeds.example.com/ShowA.xml?token=secret', normalized),
      true
    );
    assert.equal(
      isPodcastExcludedFromNotes('https://feeds.example.com/other.xml', normalized),
      false
    );
    assert.equal(isPodcastExcludedFromNotes('', normalized), false);
    assert.equal(isPodcastExcludedFromNotes('https://feeds.example.com/ShowA.xml', []), false);
  });

  it('toggles and explicitly sets excluded feed URLs immutably without duplicates', () => {
    const initial: string[] = [];
    const added = toggleExcludedFeedUrl(initial, 'HTTPS://Feeds.Example.COM/ShowA.xml/');
    assert.deepEqual(initial, []);
    assert.deepEqual(added, ['https://feeds.example.com/ShowA.xml']);

    // Idempotent explicit exclude
    const stillExcluded = toggleExcludedFeedUrl(
      added,
      'https://feeds.example.com/ShowA.xml?ref=1',
      true
    );
    assert.deepEqual(stillExcluded, ['https://feeds.example.com/ShowA.xml']);

    // Toggle off via 2-arg call
    const removed = toggleExcludedFeedUrl(stillExcluded, 'https://feeds.example.com/ShowA.xml');
    assert.deepEqual(removed, []);

    // Explicit include on already-included feed is a no-op
    const stillIncluded = toggleExcludedFeedUrl(
      removed,
      'https://feeds.example.com/ShowA.xml',
      false
    );
    assert.deepEqual(stillIncluded, []);
  });

  it('skips excluded podcasts in shouldAutoQueueEpisodeForNotes both with credits and at $0.00 (never queues or records backfill)', () => {
    const fundedWallet: NotesWalletState = {
      ...EMPTY_NOTES_WALLET,
      creditKey: SAMPLE_CREDIT_KEY,
      balanceMicros: 5_000_000,
      balanceUsd: 5,
    };
    const prefsWithExclusion = {
      ...DEFAULT_NOTES_PREFERENCES,
      autoCaptureListened: true,
      excludedFeedUrls: ['https://feeds.example.com/no-transcribe.xml'],
    };

    // With positive credits -> MUST skip, never queue
    const withCredits = shouldAutoQueueEpisodeForNotes({
      wallet: fundedWallet,
      preferences: prefsWithExclusion,
      feedUrl: 'HTTPS://FEEDS.EXAMPLE.COM/no-transcribe.xml/',
      mediaUrl: 'https://cdn.example.com/ep1.mp3',
    });
    assert.deepEqual(withCredits, { action: 'skip', reason: 'podcast_excluded' });

    // At $0.00 balance -> MUST skip, never record as pending_backfill / Queued
    const zeroBalance = shouldAutoQueueEpisodeForNotes({
      wallet: EMPTY_NOTES_WALLET,
      preferences: prefsWithExclusion,
      feedUrl: 'https://feeds.example.com/no-transcribe.xml',
      mediaUrl: 'https://cdn.example.com/ep2.mp3',
    });
    assert.deepEqual(zeroBalance, { action: 'skip', reason: 'podcast_excluded' });

    // Non-excluded public show still queues normally with credits
    const allowedShow = shouldAutoQueueEpisodeForNotes({
      wallet: fundedWallet,
      preferences: prefsWithExclusion,
      feedUrl: 'https://feeds.example.com/allowed-show.xml',
      mediaUrl: 'https://cdn.example.com/ep3.mp3',
    });
    assert.deepEqual(allowedShow, { action: 'queue_now', reason: 'credits_available' });
  });
});

describe('Smart Skip Ad Segments, DAI Audio Fingerprint & Ad-Free Transcripts (#157, #159, #161)', () => {
  it('normalizes, clamps, merges, and round-trips adSegments through server payloads and local notes', () => {
    const normalized = normalizeAdSegments(
      [
        { startSec: 600, endSec: 650, sponsor: 'SponsorB', confidence: 0.91 },
        { startSec: 649, endSec: 695, sponsor: 'SponsorB', confidence: 0.95 }, // overlapping -> merge
        { startSec: 120, endSec: 122, sponsor: 'TooShort', confidence: 0.9 }, // <5s -> drop
        { startSec: 300, endSec: 360, sponsor: 'LowConf', confidence: 0.35 }, // <0.5 -> drop
        { startSec: 3580, endSec: 3700, sponsor: 'OutroAd', confidence: 0.85 }, // clamped to 3600
      ],
      3600,
      'ai'
    );
    assert.equal(normalized.length, 2);
    assert.deepEqual(normalized[0], {
      startSec: 600,
      endSec: 695,
      sponsor: 'SponsorB',
      confidence: 0.95,
      source: 'ai',
    });
    assert.deepEqual(normalized[1], {
      startSec: 3580,
      endSec: 3600,
      sponsor: 'OutroAd',
      confidence: 0.85,
      source: 'ai',
    });

    const stub = createLocalEpisodeNoteStub({
      podcastTitle: 'Tech Show',
      episodeTitle: 'Episode 100',
      feedUrl: 'https://feeds.example.com/tech.xml',
      episodeGuid: 'ep-100',
      mediaUrl: 'https://cdn.example.com/ep100.mp3',
      durationSec: 3600,
    });
    const serverPayload = normalizeServerNotePayload(
      {
        episodeKey: stub.episodeKey,
        durationSec: 3600,
        summary: 'Great engineering interview.',
        adSegments: [
          { startSec: 420, endSec: 495, sponsor: 'AcmeVPN', confidence: 0.94 },
        ],
        transcript: [
          { startSec: 400, endSec: 418, text: 'Let us discuss memory safety in Rust.' },
          { startSec: 425, endSec: 460, text: 'This episode is brought to you by AcmeVPN, use promo code TECH.' },
          { startSec: 500, endSec: 520, text: 'Back to the interview on zero-copy parsers.' },
        ],
      },
      stub.episodeKey
    );

    const local = applyServerNoteToLocal(stub, serverPayload);
    // Round-trip through JSON serialization as persisted in SQLite `ad_segments_json`
    const roundTripped = normalizeAdSegments(
      JSON.parse(JSON.stringify(local.adSegments ?? [])),
      local.durationSec
    );
    assert.deepEqual(roundTripped, [
      {
        startSec: 420,
        endSec: 495,
        sponsor: 'AcmeVPN',
        confidence: 0.94,
        source: 'ai',
      },
    ]);
  });

  it('computes fast O(1) audioHash byte-for-byte identical to notes-server/cacheStore.mjs and differentiates DAI cuts', () => {
    // 1. Small file (<= 196,608 bytes): hashes prefix + full bytes once
    const smallBuf = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0xde, 0xad, 0xbe, 0xef]);
    const smallHash = computeAudioFingerprintHash(smallBuf.byteLength, smallBuf);
    const expectedSmall = crypto
      .createHash('sha256')
      .update(`spruce-audio-fp-v1|${smallBuf.byteLength}|`, 'utf8')
      .update(smallBuf)
      .digest('hex');
    assert.equal(smallHash, expectedSmall);
    assert.equal(isValidAudioHash(smallHash), true);

    // 2. Large file (> 196,608 bytes): hashes prefix + head + mid + tail (3 x 64 KiB slices)
    const largeSize = 52_428_800; // 50 MB MP3
    assert.ok(largeSize > AUDIO_FP_FULL_THRESHOLD);
    const head = new Uint8Array(AUDIO_FP_SLICE_BYTES).fill(0x11);
    const mid = new Uint8Array(AUDIO_FP_SLICE_BYTES).fill(0x22);
    const tail = new Uint8Array(AUDIO_FP_SLICE_BYTES).fill(0x33);

    const largeHash = computeAudioFingerprintHash(largeSize, head, mid, tail);
    const expectedLarge = crypto
      .createHash('sha256')
      .update(`spruce-audio-fp-v1|${largeSize}|`, 'utf8')
      .update(head)
      .update(mid)
      .update(tail)
      .digest('hex');
    assert.equal(largeHash, expectedLarge);

    // 3. Different DAI pre-roll cut -> distinct audioHash even for same fileSize
    const altHead = new Uint8Array(AUDIO_FP_SLICE_BYTES).fill(0x44);
    const daiCutHash = computeAudioFingerprintHash(largeSize, altHead, mid, tail);
    assert.notEqual(daiCutHash, largeHash);
  });

  it('queries free unauthenticated POST /ad-timestamps/lookup and passes audioHash on download-time /queue', async () => {
    const audioHash = 'c'.repeat(64);
    const episodeKey = 'd'.repeat(64);
    let sawLookupAuthHeader: string | undefined;
    let lookupBody: Record<string, unknown> | null = null;
    let queueBody: Record<string, unknown> | null = null;

    const mockFetch = makeMockFetch((url, init) => {
      if (url.endsWith('/ad-timestamps/lookup')) {
        sawLookupAuthHeader = init?.headers?.Authorization;
        lookupBody = init?.body ? JSON.parse(init.body) : null;
        return {
          status: 200,
          body: {
            hit: true,
            matchType: 'audioHash',
            adSegments: [
              { startSec: 180, endSec: 255, sponsor: 'CoffeeCo', confidence: 0.93 },
            ],
            updatedAt: 1_760_000_000_000,
          },
        };
      }
      if (url.endsWith('/queue')) {
        queueBody = init?.body ? JSON.parse(init.body) : null;
        return {
          status: 202,
          body: {
            status: 'queued',
            jobId: 'job_download_1',
            episodeKey,
          },
        };
      }
      return { status: 404, body: { error: 'not_found' } };
    });

    const lookupRes = await lookupAdTimestampsApi({
      audioHash,
      episodeKey,
      durationSec: 2400,
      fetchImpl: mockFetch,
    });
    assert.equal(sawLookupAuthHeader, undefined);
    assert.deepEqual(lookupBody, { audioHash, episodeKey });
    assert.equal(lookupRes.hit, true);
    assert.equal(lookupRes.matchType, 'audioHash');
    assert.equal(lookupRes.adSegments.length, 1);
    assert.equal(lookupRes.adSegments[0].sponsor, 'CoffeeCo');
    assert.equal(lookupRes.adSegments[0].source, 'ai');

    const queueRes = await queueEpisodeNoteApi({
      creditKey: SAMPLE_CREDIT_KEY,
      payload: {
        episodeKey,
        audioHash,
        mediaUrl: 'https://cdn.example.com/ep-dl.mp3',
        podcastTitle: 'Daily Tech',
        episodeTitle: 'Download Triggered',
      },
      fetchImpl: mockFetch,
    });
    assert.equal(queueRes.status, 'queued');
    assert.equal((queueBody as Record<string, unknown> | null)?.audioHash, audioHash);
  });

  it('strips ad cues from transcripts, Obsidian Markdown exports, and local search while preserving adSegments (#161)', () => {
    const adSegments = [
      { startSec: 300, endSec: 390, sponsor: 'BetterSleep', confidence: 0.96, source: 'ai' as const },
    ];
    const rawTranscript = [
      { startSec: 270, endSec: 298, speaker: 'Host', text: 'We talked about sourdough fermentation basics.' },
      { startSec: 302, endSec: 345, speaker: 'Host', text: 'Quick break: BetterSleep mattress promo code SNOOZE40 for forty percent off.' },
      { startSec: 346, endSec: 395, speaker: 'Host', text: 'Visit BetterSleep dot com slash show today.' }, // majority (44/49s) inside ad -> strip!
      { startSec: 392, endSec: 420, speaker: 'Guest', text: 'And back to hydration ratios for country loaves.' },
    ];

    const stripped = stripAdSegmentsFromTranscript(rawTranscript, adSegments);
    assert.equal(stripped.length, 2);
    assert.equal(stripped[0].startSec, 270);
    assert.equal(stripped[1].startSec, 392);

    // Even if an older local note still holds raw ad cues alongside adSegments,
    // Markdown export, local search, and transcript slice extraction MUST exclude the ad!
    const noteWithRawAds = makeSampleNote({
      episodeGuid: 'ep-adfree-check',
      podcastTitle: 'Baking Science',
      episodeTitle: 'Sourdough Hydration',
      summary: 'Deep dive into sourdough fermentation and hydration ratios.',
      highlights: [{ timeSec: 270, text: 'Sourdough fermentation basics' }],
      booksAndTools: ['Dutch Oven'],
      peopleAndOrgs: ['Baker Bob'],
      links: [],
      figuresAndQuotes: [],
      tags: ['baking'],
      transcript: rawTranscript,
      adSegments,
    });

    const md = generateObsidianMarkdown(noteWithRawAds);
    assert.equal(md.includes('SNOOZE40'), false);
    assert.equal(md.includes('BetterSleep'), false);
    assert.ok(md.includes('sourdough fermentation basics'));
    assert.ok(md.includes('hydration ratios for country loaves'));

    // Searching for the sponsor promo code returns ZERO matches!
    const adSearchHits = searchNotesLocally([noteWithRawAds], 'SNOOZE40 BetterSleep', {
      nowMs: FIXED_NOW_MS,
    });
    assert.equal(adSearchHits.length, 0);

    // Transcript slice extraction also excludes ad cues
    const slices = extractMatchingTranscriptSlices(noteWithRawAds, ['BetterSleep', 'SNOOZE40']);
    assert.equal(slices.slices.length, 0);

    // Editorial content remains searchable and intact, and adSegments stay preserved for Smart Skip!
    const editorialHits = searchNotesLocally([noteWithRawAds], 'sourdough hydration', {
      nowMs: FIXED_NOW_MS,
    });
    assert.equal(editorialHits.length, 1);
    assert.equal(editorialHits[0].note.adSegments?.length, 1);
  });

  it('never leaks private listenedAt/createdAt timestamps in /search-rerank candidates (#202)', () => {
    const withPublish = makeSampleNote({
      episodeGuid: 'ep-privacy-pub',
      publishedAt: Date.UTC(2024, 2, 15, 0, 0, 0),
      listenedAt: Date.UTC(2026, 4, 22, 18, 30, 0),
      createdAt: Date.UTC(2026, 4, 22, 18, 35, 0),
    });
    const withoutPublish = makeSampleNote({
      episodeGuid: 'ep-privacy-nopub',
      publishedAt: 0,
      listenedAt: Date.UTC(2026, 4, 23, 9, 15, 0),
      createdAt: Date.UTC(2026, 4, 23, 9, 20, 0),
    });

    const hits = searchNotesLocally([withPublish, withoutPublish], 'cutting knives', {
      nowMs: FIXED_NOW_MS,
    });
    const candidates = buildRerankCandidates(hits);
    const cPub = candidates.find((c) => c.episodeKey === withPublish.episodeKey);
    const cNoPub = candidates.find((c) => c.episodeKey === withoutPublish.episodeKey);
    assert.ok(cPub);
    assert.ok(cNoPub);
    assert.equal(cPub.publishedAt, '2024-03-15T00:00:00.000Z');
    assert.equal(cNoPub.publishedAt, '');
  });

  it('honors skipPrivateFeeds=false for remote authenticated feeds while still blocking local/imported media (#202)', () => {
    const fundedWallet: NotesWalletState = {
      ...EMPTY_NOTES_WALLET,
      creditKey: SAMPLE_CREDIT_KEY,
      balanceMicros: 5_000_000,
      balanceUsd: 5,
    };
    const allowPrivatePrefs = {
      ...DEFAULT_NOTES_PREFERENCES,
      autoCaptureListened: true,
      skipPrivateFeeds: false,
    };

    const allowedRemotePrivate = shouldAutoQueueEpisodeForNotes({
      wallet: fundedWallet,
      preferences: allowPrivatePrefs,
      feedUrl: 'https://www.patreon.com/rss/creator?auth=token123',
      mediaUrl: 'https://cdn.patreon.com/ep1.mp3',
    });
    assert.equal(allowedRemotePrivate.action, 'queue_now');

    const blockedLocalFile = shouldAutoQueueEpisodeForNotes({
      wallet: fundedWallet,
      preferences: allowPrivatePrefs,
      feedUrl: 'local://imported',
      mediaUrl: 'file:///var/mobile/Documents/book.mp3',
      isImportedMedia: true,
    });
    assert.deepEqual(blockedLocalFile, { action: 'skip', reason: 'local_media' });
  });
});

describe('Half-off cached pricing, strict recovery keys & jargon-free errors', () => {
  it('prices cached episodes at exactly half of fresh (min 1 micro)', () => {
    const fresh = estimateEpisodeCostMicros(3600, false, false);
    const cached = estimateEpisodeCostMicros(3600, false, true);
    assert.equal(cached, Math.max(1, Math.ceil(fresh * 0.5)));
    assert.ok(cached < fresh);
    const freshTranscript = estimateEpisodeCostMicros(3600, true, false);
    assert.equal(estimateEpisodeCostMicros(3600, true, true), Math.ceil(freshTranscript * 0.5));
  });

  it('exposes archive pricing defaults and tolerates servers omitting margin fields', async () => {
    assert.equal(DEFAULT_NOTES_PRICING.archiveMicrosPerGbMonth, 30_000);
    assert.equal(DEFAULT_NOTES_PRICING.archiveUsdPerGbMonth, 0.03);
    assert.equal(DEFAULT_NOTES_PRICING.archiveGraceDays, 30);
    assert.equal('marginPct' in DEFAULT_NOTES_PRICING, false);

    const health = await checkNotesHealthApi(
      undefined,
      makeMockFetch(() => ({
        status: 200,
        body: { ok: true, ready: true, pricing: { estPerHourAudioUsd: 0.03, archiveUsdPerGbMonth: 0.03 } },
      }))
    );
    assert.equal(health.configured, true);
    assert.equal(health.pricing.marginPct, undefined);
    assert.equal(health.pricing.archiveMicrosPerGbMonth, 30_000);
    assert.equal(health.pricing.archiveGraceDays, 30);
  });

  it('normalizeCreditKey strips whitespace, quotes, zero-width chars, lowercases and is strict', () => {
    const hex = '0123456789abcdef'.repeat(4);
    const key = `pine_${hex}`;
    assert.equal(normalizeCreditKey(key), key);
    assert.equal(normalizeCreditKey(`  “${key.toUpperCase().replace('PINE_', 'pine_')}”\n`), key);
    assert.equal(normalizeCreditKey(`Bearer ${key}`), key);
    assert.equal(normalizeCreditKey(`pine_\u200B${hex.slice(0, 32)} ${hex.slice(32)}`), key);
    assert.equal(normalizeCreditKey(`'${key}'`), key);
    assert.equal(normalizeCreditKey(`pine_${hex.slice(0, 63)}`), null);
    assert.equal(normalizeCreditKey(`pine_${hex}0`), null);
    assert.equal(normalizeCreditKey(`pine_${'g'.repeat(64)}`), null);
    assert.equal(normalizeCreditKey('pine_abcdefghijklmnopqrstuvwxyz'), null);
    assert.equal(normalizeCreditKey(null), null);
    assert.equal(isValidCreditKey(key), true);
    assert.equal(isValidCreditKey('pine_short'), false);
  });

  it('maps raw server errors to plain language', async () => {
    const unauthorized = makeMockFetch(() => ({ status: 401, body: { error: 'BAD_KEY' } }));
    await assert.rejects(
      getNotesWalletBalanceApi(SAMPLE_CREDIT_KEY, undefined, unauthorized),
      (err: unknown) =>
        err instanceof NotesApiError &&
        err.code === 'UNAUTHORIZED' &&
        err.message === "That recovery key wasn't recognized."
    );
    const insufficient = makeMockFetch(() => ({
      status: 402,
      body: { error: 'INSUFFICIENT_CREDITS', balanceMicros: 0 },
    }));
    await assert.rejects(
      getNotesWalletBalanceApi(SAMPLE_CREDIT_KEY, undefined, insufficient),
      (err: unknown) =>
        err instanceof NotesApiError &&
        err.code === 'INSUFFICIENT_CREDITS' &&
        err.message === 'Add credits to continue.'
    );
    const notConfigured = makeMockFetch(() => ({
      status: 503,
      body: { error: 'NOT_CONFIGURED', message: 'BTCPay Server is not configured' },
    }));
    await assert.rejects(
      createTopupInvoiceApi({ amountUsd: 5, fetchImpl: notConfigured }),
      (err: unknown) =>
        err instanceof NotesApiError &&
        err.code === 'NOT_CONFIGURED' &&
        err.message === 'Top-ups are almost ready.'
    );
    const leaky = makeMockFetch(() => ({
      status: 500,
      body: { message: 'DeepInfra Whisper provider exploded' },
    }));
    await assert.rejects(
      getNotesWalletBalanceApi(SAMPLE_CREDIT_KEY, undefined, leaky),
      (err: unknown) => err instanceof NotesApiError && !/deepinfra|whisper/i.test(err.message)
    );
    // Hosts change with server config, so a message naming any language model is hidden too.
    const leakyModel = makeMockFetch(() => ({
      status: 502,
      body: { message: 'Language model provider fallback returned HTTP 503' },
    }));
    await assert.rejects(
      getNotesWalletBalanceApi(SAMPLE_CREDIT_KEY, undefined, leakyModel),
      (err: unknown) => err instanceof NotesApiError && !/model|provider|fallback/i.test(err.message)
    );
  });

  it('exported markdown digest no longer mentions internal folder paths', () => {
    const md = generateBulkMarkdownDigest([makeSampleNote()]);
    assert.equal(md.includes('pine_notes'), false);
    assert.equal(md.includes('Documents/'), false);
  });
});

describe('Archive Mode client models & API', () => {
  const EP_KEY = 'a'.repeat(64);
  const GB = 1024 * 1024 * 1024;

  it('has safe archive preference defaults and normalization', () => {
    assert.deepEqual(DEFAULT_ARCHIVE_PREFERENCES, { enabled: false, excludedFeedUrls: [] });
    assert.deepEqual(normalizeArchivePreferences(null), { enabled: false, excludedFeedUrls: [] });
    const prefs = normalizeArchivePreferences({
      enabled: true,
      excludedFeedUrls: ['https://Feeds.Example.com/a.xml/', 'https://feeds.example.com/a.xml', 42],
    });
    assert.equal(prefs.enabled, true);
    assert.equal(prefs.excludedFeedUrls.length, 1);
    assert.equal(
      isPodcastExcludedFromNotes('https://feeds.example.com/a.xml', prefs.excludedFeedUrls),
      true
    );
  });

  it('formats size, monthly cost and grace days', () => {
    assert.equal(formatArchiveSize(0), '0 MB');
    assert.equal(formatArchiveSize(1.42 * GB), '1.42 GB');
    assert.equal(formatArchiveSize(1.25 * 1024 * GB), '1.25 TB');
    assert.equal(estimateArchiveMonthlyMicros(GB), 30_000);
    assert.equal(estimateArchiveMonthlyMicros(GB, 30_000, true), 15_000);
    assert.equal(estimateArchiveMonthlyMicros(0), 0);
    assert.equal(formatArchiveMonthlyCost(0), '$0.00/mo');
    assert.equal(formatArchiveMonthlyCost(30_000), '$0.03/mo');
    assert.equal(formatArchiveMonthlyCost(4), '<$0.01/mo');
    assert.equal(daysUntil(Date.UTC(2026, 0, 31), Date.UTC(2026, 0, 1)), 30);
    assert.equal(daysUntil(0, 10), 0);
  });

  it('calls /archive/store, /list, /remove and /download-url with the bearer key', async () => {
    const calls: Array<{ url: string; method?: string; auth?: string; body?: string }> = [];
    const fetchImpl = makeMockFetch((url, init) => {
      calls.push({ url, method: init?.method, auth: init?.headers?.Authorization, body: init?.body });
      if (url.endsWith('/archive/store')) {
        return {
          status: 200,
          body: {
            archived: true,
            item: {
              episodeKey: EP_KEY,
              sizeBytes: 50 * 1024 * 1024,
              archivedAt: '2026-07-01T00:00:00.000Z',
              graceUntilMs: null,
              inGrace: false,
              monthlyCostMicros: 1_465,
            },
            balanceMicros: 4_000_000,
          },
        };
      }
      if (url.endsWith('/archive/list')) {
        return {
          status: 200,
          body: {
            configured: true,
            items: [
              { episodeKey: EP_KEY, sizeBytes: GB, monthlyCostMicros: 30_000, inGrace: false },
              {
                episodeKey: 'b'.repeat(64),
                sizeBytes: GB / 2,
                monthlyCostMicros: 15_000,
                inGrace: true,
                graceUntilMs: Date.UTC(2026, 7, 1),
              },
              { episodeKey: 'not-valid', sizeBytes: 5 },
            ],
            totalBytes: 1.5 * GB,
            monthlyCostMicros: 45_000,
            inGraceCount: 1,
            earliestGraceUntilMs: Date.UTC(2026, 7, 1),
            graceDays: 30,
          },
        };
      }
      if (url.endsWith('/archive/remove')) return { status: 200, body: { removed: true } };
      if (url.endsWith('/archive/download-url')) {
        return { status: 200, body: { url: 'https://store.example.com/x?sig=1', expiresInSec: 900 } };
      }
      return { status: 404, body: {} };
    });

    const stored = await archiveEpisodeApi({
      creditKey: SAMPLE_CREDIT_KEY,
      input: { episodeKey: EP_KEY, mediaUrl: 'https://cdn.example.com/ep.mp3', podcastTitle: 'Show' },
      fetchImpl,
    });
    assert.equal(stored.item?.episodeKey, EP_KEY);
    assert.equal(stored.item?.bytes, 50 * 1024 * 1024);
    assert.equal(stored.item?.status, 'active');
    assert.equal(stored.balanceMicros, 4_000_000);

    const list = await listArchivedEpisodesApi({ creditKey: SAMPLE_CREDIT_KEY, fetchImpl });
    assert.equal(list.items.length, 2);
    assert.equal(list.inGraceCount, 1);
    assert.equal(list.earliestGraceUntilMs, Date.UTC(2026, 7, 1));
    assert.equal(list.totalBytes, 1.5 * GB);
    assert.equal(list.items[1].status, 'grace');

    await removeArchivedEpisodeApi({ creditKey: SAMPLE_CREDIT_KEY, episodeKey: EP_KEY, fetchImpl });
    const dl = await getArchiveDownloadUrlApi({
      creditKey: SAMPLE_CREDIT_KEY,
      episodeKey: EP_KEY,
      fetchImpl,
    });
    assert.equal(dl.url, 'https://store.example.com/x?sig=1');
    assert.ok(dl.expiresAtMs && dl.expiresAtMs > Date.now());

    assert.deepEqual(
      calls.map((c) => [c.method, c.url.split('/api/notes')[1]]),
      [
        ['POST', '/archive/store'],
        ['GET', '/archive/list'],
        ['POST', '/archive/remove'],
        ['POST', '/archive/download-url'],
      ]
    );
    for (const c of calls) assert.equal(c.auth, `Bearer ${SAMPLE_CREDIT_KEY}`);
  });

  it('rejects archive calls without a valid key and maps 402 cleanly', async () => {
    await assert.rejects(
      listArchivedEpisodesApi({ creditKey: 'nope' }),
      (err: unknown) => err instanceof NotesApiError && err.code === 'UNAUTHORIZED'
    );
    await assert.rejects(
      archiveEpisodeApi({
        creditKey: SAMPLE_CREDIT_KEY,
        input: { episodeKey: EP_KEY, mediaUrl: 'file:///local.mp3' },
        fetchImpl: makeMockFetch(() => ({ status: 200, body: {} })),
      }),
      (err: unknown) => err instanceof NotesApiError && err.code === 'INVALID_INPUT'
    );
    await assert.rejects(
      archiveEpisodeApi({
        creditKey: SAMPLE_CREDIT_KEY,
        input: { episodeKey: EP_KEY, mediaUrl: 'https://cdn.example.com/ep.mp3' },
        fetchImpl: makeMockFetch(() => ({ status: 402, body: { error: 'INSUFFICIENT_CREDITS' } })),
      }),
      (err: unknown) =>
        err instanceof NotesApiError &&
        err.code === 'INSUFFICIENT_CREDITS' &&
        err.message === 'Add credits to continue.'
    );
  });
});

// ---------------------------------------------------------------------------
// Review 2026-12-04 — Notes client fixes
// ---------------------------------------------------------------------------

/** Deterministic clock for the search scheduler: timers fire only on `advance`. */
function makeFakeClock(): SchedulerClock & { advance(ms: number): void } {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { due: number; fn: () => void }>();
  return {
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { due: now + ms, fn });
      return id;
    },
    clearTimeout(handle) {
      timers.delete(handle as number);
    },
    advance(ms) {
      now += ms;
      for (const [id, t] of [...timers.entries()].sort((a, b) => a[1].due - b[1].due)) {
        if (t.due <= now && timers.delete(id)) t.fn();
      }
    },
  };
}

function makeSchedulerHarness(opts?: { canRunPaid?: () => boolean }) {
  const clock = makeFakeClock();
  const runs: { query: string; paid: boolean }[] = [];
  const requestIds: number[] = [];
  const run = (query: string, paid: boolean, requestId: number) => {
    runs.push({ query, paid });
    requestIds.push(requestId);
  };
  const scheduler = new HybridSearchScheduler({
    clock,
    canRunPaid: opts?.canRunPaid ?? (() => true),
  });
  /** A keystroke: the input handler records it, then the render effect re-plans. */
  const type = (text: string) => {
    scheduler.keyboardEdit(text);
    return scheduler.queryChanged(text, run);
  };
  /** A partial transcript: same order as the screen's voice handler and effect. */
  const hearPartial = (text: string) => {
    scheduler.voicePartial(text);
    return scheduler.queryChanged(text, run);
  };
  return {
    clock,
    runs,
    run,
    scheduler,
    type,
    hearPartial,
    paidRuns: () => runs.filter((r) => r.paid),
    lastRequestId: () => requestIds[requestIds.length - 1],
  };
}

describe('One paid AI search per intent (UI-04, UI-05)', () => {
  it('Search pressed within the 550 ms debounce runs exactly one paid search', () => {
    const h = makeSchedulerHarness();
    assert.equal(h.type('best episodes'), 'scheduled');
    h.clock.advance(200);
    h.scheduler.submit('best episodes', h.run);
    h.clock.advance(2_000);
    assert.deepEqual(h.paidRuns(), [{ query: 'best episodes', paid: true }]);
  });

  it('Search pressed after the debounced result adds no call', () => {
    const h = makeSchedulerHarness();
    h.type('best episodes');
    h.clock.advance(600);
    h.scheduler.settled(h.lastRequestId(), true);
    h.scheduler.submit('best episodes ', h.run);
    // The input re-render with the same text must keep the result, not re-plan it.
    assert.equal(h.scheduler.queryChanged('best episodes', h.run), 'keep');
    h.clock.advance(2_000);
    assert.equal(h.paidRuns().length, 1);
  });

  it('voice partials then a final transcript run one paid search, for the final text', () => {
    const h = makeSchedulerHarness();
    assert.equal(h.hearPartial('best epis'), 'local_only');
    h.clock.advance(700);
    h.hearPartial('best episodes');
    h.clock.advance(1_850);
    h.scheduler.voiceFinal('best episodes', h.run);
    assert.equal(h.scheduler.queryChanged('best episodes', h.run), 'keep');
    h.clock.advance(2_000);
    assert.deepEqual(h.runs, [{ query: 'best episodes', paid: true }]);
  });

  it('a final transcript that differs from the last partial is not searched twice', () => {
    const h = makeSchedulerHarness();
    h.hearPartial('best episodes');
    h.scheduler.voiceFinal('best episodes ever', h.run);
    // A render still showing the partial must not clear the final search's record.
    assert.equal(h.scheduler.queryChanged('best episodes', h.run), 'keep');
    assert.equal(h.scheduler.queryChanged('best episodes ever', h.run), 'keep');
    h.clock.advance(2_000);
    assert.deepEqual(h.runs, [{ query: 'best episodes ever', paid: true }]);
  });

  it('typing after dictation ended without a final result searches again', () => {
    const h = makeSchedulerHarness();
    h.hearPartial('best episodes');
    assert.equal(h.type(''), 'local_only');
    assert.equal(h.type('best episodes'), 'scheduled');
    h.clock.advance(600);
    assert.deepEqual(h.paidRuns(), [{ query: 'best episodes', paid: true }]);
  });

  it('a failed paid search can be retried; new text is searched again', () => {
    const h = makeSchedulerHarness();
    h.scheduler.submit('knives', h.run);
    h.scheduler.settled(h.lastRequestId(), false);
    h.scheduler.submit('knives', h.run);
    assert.equal(h.paidRuns().length, 2);
    assert.equal(h.type('knives and stones'), 'scheduled');
    h.clock.advance(600);
    assert.equal(h.paidRuns().length, 3);
  });

  it('a keystroke just before the debounce fires cancels the old text', () => {
    const h = makeSchedulerHarness();
    h.type('best episodes');
    h.clock.advance(549);
    h.scheduler.keyboardEdit('best episodes ever');
    // The render for the new text lags; the old timer must not search old text.
    h.clock.advance(10);
    assert.equal(h.runs.length, 0);
    h.scheduler.queryChanged('best episodes ever', h.run);
    h.clock.advance(600);
    assert.deepEqual(h.paidRuns(), [{ query: 'best episodes ever', paid: true }]);
  });

  it('a late failure of a replaced search does not allow a second charge', () => {
    const h = makeSchedulerHarness();
    h.scheduler.submit('knives', h.run);
    const firstRequest = h.lastRequestId();
    h.type('knives and');
    h.type('knives');
    h.scheduler.submit('knives', h.run);
    h.scheduler.settled(firstRequest, false);
    h.scheduler.submit('knives', h.run);
    assert.equal(h.paidRuns().length, 2);
  });

  it('without credits, typing stays local and Search runs a free local search', () => {
    const h = makeSchedulerHarness({ canRunPaid: () => false });
    assert.equal(h.type('best episodes'), 'local_only');
    h.clock.advance(2_000);
    h.scheduler.submit('best episodes', h.run);
    assert.deepEqual(h.runs, [{ query: 'best episodes', paid: false }]);
  });
});

describe('Custom top-up amounts and server limits (UI-44, B40)', () => {
  const bounds = { minUsd: 1, maxUsd: 100 };

  it('accepts a comma or a dot as the decimal mark', () => {
    assert.deepEqual(parseCustomTopupUsd('15,50', bounds), { status: 'ok', amountUsd: 15.5 });
    assert.deepEqual(parseCustomTopupUsd('15.50', bounds), { status: 'ok', amountUsd: 15.5 });
    assert.deepEqual(parseCustomTopupUsd(' $20 ', bounds), { status: 'ok', amountUsd: 20 });
  });

  it('reports text that does not parse instead of silently using the pack', () => {
    assert.deepEqual(parseCustomTopupUsd('', bounds), { status: 'empty' });
    assert.deepEqual(parseCustomTopupUsd('  ', bounds), { status: 'empty' });
    assert.equal(parseCustomTopupUsd('$', bounds).status, 'unparseable');
    assert.equal(parseCustomTopupUsd('abc', bounds).status, 'unparseable');
    assert.equal(parseCustomTopupUsd('1,000', bounds).status, 'unparseable');
    assert.equal(parseCustomTopupUsd('15.505', bounds).status, 'unparseable');
    assert.deepEqual(parseCustomTopupUsd('0,50', bounds), {
      status: 'out_of_range',
      amountUsd: 0.5,
    });
  });

  it('uses server pricing limits and falls back to the built-in ones', async () => {
    assert.deepEqual(resolveTopupBounds({ minTopupUsd: 0.5, maxTopupUsd: 500 }), {
      minUsd: 0.5,
      maxUsd: 500,
    });
    assert.deepEqual(resolveTopupBounds({ minTopupUsd: 0, maxTopupUsd: Number.NaN }), {
      minUsd: 1,
      maxUsd: 100,
    });
    assert.equal(formatTopupLimitUsd(0.5), '$0.50');
    assert.equal(formatTopupLimitUsd(100), '$100');

    let reachedServer = false;
    const fetchImpl = makeMockFetch(() => {
      reachedServer = true;
      return {
        status: 200,
        body: {
          invoiceId: 'inv_half_dollar',
          bolt11: SAMPLE_BOLT11,
          amountSats: 500,
          amountUsd: 0.5,
          expiresAtMs: FIXED_NOW_MS + 900_000,
        },
      };
    });
    await assert.rejects(
      createTopupInvoiceApi({ creditKey: SAMPLE_CREDIT_KEY, amountUsd: 0.5, fetchImpl }),
      (err: unknown) => err instanceof NotesApiError && err.code === 'INVALID_INPUT'
    );
    assert.equal(reachedServer, false);
    const inv = await createTopupInvoiceApi({
      creditKey: SAMPLE_CREDIT_KEY,
      amountUsd: 0.5,
      pricing: { minTopupUsd: 0.5, maxTopupUsd: 500 },
      fetchImpl,
    });
    assert.equal(reachedServer, true);
    assert.equal(inv.amountUsd, 0.5);
  });
});

describe('Health, job polling and per-endpoint deadlines (B39, B05, B15)', () => {
  it('top-up readiness ignores inference readiness when BTCPay is off', async () => {
    const health = await checkNotesHealthApi(
      undefined,
      makeMockFetch(() => ({ status: 200, body: { ok: true, ready: true, btcpayConfigured: false } }))
    );
    assert.equal(health.configured, false);
    const preferred = await checkNotesHealthApi(
      undefined,
      makeMockFetch(() => ({
        status: 200,
        body: { ok: true, ready: false, configured: true, btcpayConfigured: true },
      }))
    );
    assert.equal(preferred.configured, true);
  });

  it('a ready job without a note object returns no note, so polling continues', async () => {
    const res = await pollNoteJobApi({
      jobId: 'job_storage_blip',
      creditKey: SAMPLE_CREDIT_KEY,
      fetchImpl: makeMockFetch(() => ({
        status: 200,
        body: { jobId: 'job_storage_blip', episodeKey: 'a'.repeat(64), status: 'ready', note: null },
      })),
    });
    assert.equal(res.status, 'ready');
    assert.equal(res.note, undefined);
  });

  it('503 storage errors are retryable; client errors are not', async () => {
    await assert.rejects(
      pollNoteJobApi({
        jobId: 'job_503',
        creditKey: SAMPLE_CREDIT_KEY,
        fetchImpl: makeMockFetch(() => ({
          status: 503,
          headers: { 'retry-after': '5' },
          body: { error: 'STORAGE_UNAVAILABLE' },
        })),
      }),
      (err: unknown) => isRetryableNotesError(err)
    );
    assert.equal(isRetryableNotesError(new NotesApiError('NETWORK', 'offline')), true);
    assert.equal(
      isRetryableNotesError(new NotesApiError('INVALID_INPUT', 'bad', { statusCode: 400 })),
      false
    );
    assert.equal(
      isRetryableNotesError(new NotesApiError('SERVER_ERROR', 'boom', { statusCode: 500 })),
      false
    );
  });

  it('deadlines sit above the server worst case for search, clip and archive', () => {
    assert.ok(NOTES_SEARCH_TIMEOUT_MS > 2 * 20_000, 'two 20 s LLM attempts on failover');
    assert.ok(NOTES_CLIP_TIMEOUT_MS > 120_000 + 120_000, 'download plus ffmpeg budget');
    assert.ok(NOTES_ARCHIVE_STORE_TIMEOUT_MS > 300_000, 'archive download budget');
  });

  it('search keeps waiting past the default 20 s and aborts at its own deadline', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let aborted = false;
    const hangingFetch: NotesFetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      });
    const search = searchExpandApi({
      query: 'knives',
      nowIso: new Date(FIXED_NOW_MS).toISOString(),
      creditKey: SAMPLE_CREDIT_KEY,
      fetchImpl: hangingFetch,
    });
    t.mock.timers.tick(NOTES_FETCH_TIMEOUT_MS + 1);
    assert.equal(aborted, false);
    t.mock.timers.tick(NOTES_SEARCH_TIMEOUT_MS - NOTES_FETCH_TIMEOUT_MS);
    assert.equal(aborted, true);
    await assert.rejects(search, (err: unknown) => err instanceof NotesApiError && err.code === 'NETWORK');
  });

  it('archive store waits through the server download budget', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let aborted = false;
    let respond: ((v: Awaited<ReturnType<NotesFetchLike>>) => void) | null = null;
    const slowFetch: NotesFetchLike = (_url, init) =>
      new Promise((resolve) => {
        respond = resolve;
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
        });
      });
    const stored = archiveEpisodeApi({
      creditKey: SAMPLE_CREDIT_KEY,
      input: { episodeKey: 'c'.repeat(64), mediaUrl: 'https://cdn.example.com/long.mp3' },
      fetchImpl: slowFetch,
    });
    t.mock.timers.tick(300_000);
    assert.equal(aborted, false);
    respond!({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ item: { episodeKey: 'c'.repeat(64), sizeBytes: 10 } }),
    });
    const res = await stored;
    assert.equal(res.item?.episodeKey, 'c'.repeat(64));
  });
});

describe('Pending top-up retention (B25)', () => {
  const NOW = FIXED_NOW_MS;
  const makeRecord = (i: number, expiresAtMs: number) => ({
    invoiceId: `inv_${i}`,
    expiresAtMs,
    createdAt: NOW - 1_000_000 + i,
  });

  it('keeps every unresolved record inside the grace window, even past the cap', () => {
    let list: ReturnType<typeof makeRecord>[] = [];
    for (let i = 0; i < PENDING_TOPUP_SOFT_CAP + 1; i++) {
      list = mergePendingTopup(list, makeRecord(i, NOW + 900_000), NOW);
    }
    assert.equal(list.length, PENDING_TOPUP_SOFT_CAP + 1);
    assert.equal(list[0].invoiceId, `inv_${PENDING_TOPUP_SOFT_CAP}`);
  });

  it('over the cap, evicts only records past expiry plus grace, oldest first', () => {
    const longExpired = NOW - PENDING_TOPUP_EXPIRY_GRACE_MS - 1;
    const recentlyExpired = NOW - 60_000;
    const existing = [
      ...Array.from({ length: PENDING_TOPUP_SOFT_CAP - 2 }, (_, i) => makeRecord(i, NOW + 900_000)),
      makeRecord(50, recentlyExpired),
      makeRecord(60, longExpired),
      makeRecord(61, longExpired),
    ];
    const next = mergePendingTopup(existing, makeRecord(99, NOW + 900_000), NOW);
    const ids = next.map((r) => r.invoiceId);
    assert.equal(next.length, PENDING_TOPUP_SOFT_CAP);
    assert.ok(ids.includes('inv_99'));
    assert.ok(ids.includes('inv_50'), 'recently expired may still settle');
    assert.ok(!ids.includes('inv_60'));
    assert.ok(!ids.includes('inv_61'));
  });

  it('replacing an existing invoice does not duplicate it', () => {
    const first = mergePendingTopup([], makeRecord(1, NOW + 900_000), NOW);
    const again = mergePendingTopup(first, { ...makeRecord(1, NOW + 900_000), createdAt: NOW }, NOW);
    assert.equal(again.length, 1);
    assert.equal(again[0].createdAt, NOW);
  });
});

describe('Capture rules and queue payload (UI-22, B30)', () => {
  const privateEp = {
    feedUrl: 'https://www.patreon.com/rss/creator?auth=secret_token_xyz',
    mediaUrl: 'https://cdn.example.com/private.mp3',
  };

  it('allows private episodes when Skip Private Feeds is off, never local media', () => {
    assert.equal(getNotesCaptureBlock(privateEp, { skipPrivateFeeds: true }), 'private_feed');
    assert.equal(getNotesCaptureBlock(privateEp, { skipPrivateFeeds: false }), null);
    assert.equal(
      getNotesCaptureBlock({ ...privateEp, isImportedMedia: true }, { skipPrivateFeeds: false }),
      'local_media'
    );
    assert.equal(
      getNotesCaptureBlock(
        { feedUrl: 'https://feeds.example.com/a.xml', mediaUrl: 'file:///x.mp3' },
        { skipPrivateFeeds: false }
      ),
      'local_media'
    );
    assert.equal(
      getNotesCaptureBlock(
        { feedUrl: 'https://feeds.example.com/a.xml', mediaUrl: 'https://cdn.example.com/a.mp3' },
        { skipPrivateFeeds: true }
      ),
      null
    );
  });

  it('omits the transcript link when the request has no public feed (media-only key)', () => {
    const note = makeSampleNote({ transcriptUrl: 'https://transcripts.example.org/t.vtt' });
    const mediaOnly = buildQueueNotePayload(note, { serverEpisodeKey: 'd'.repeat(64) });
    assert.equal(mediaOnly.feedUrl, undefined);
    assert.equal(mediaOnly.guid, undefined);
    assert.equal('transcriptUrl' in mediaOnly, false);

    const withFeed = buildQueueNotePayload(note, {
      serverEpisodeKey: note.episodeKey,
      publicFeedUrl: note.feedUrl,
    });
    assert.equal(withFeed.feedUrl, note.feedUrl);
    assert.equal(withFeed.guid, note.episodeGuid);
    assert.equal(withFeed.transcriptUrl, 'https://transcripts.example.org/t.vtt');
  });
});

describe('Private URLs never leave the device in exports or shares (E81, E82)', () => {
  const privateNote = makeSampleNote({
    feedUrl: 'https://www.patreon.com/rss/creator?auth=secret_token_xyz',
    mediaUrl: 'https://cdn.example.com/private.mp3?token=abc123',
  });

  it('Obsidian Markdown omits private feed and audio URLs', () => {
    assert.equal(isPrivateNoteSource(privateNote), true);
    const md = generateObsidianMarkdown(privateNote);
    assert.equal(md.includes('secret_token_xyz'), false);
    assert.equal(md.includes('token=abc123'), false);
    assert.equal(/audio_url:|feed_url:/.test(md), false);
    assert.match(md, /episode_key: /);

    const publicMd = generateObsidianMarkdown(makeSampleNote());
    assert.match(publicMd, /feed_url: "https:\/\/feeds\.example\.com\/culinary-craft\.xml"/);
  });

  it('stale stored Markdown with private URLs is regenerated before export', () => {
    const stale = { ...privateNote, notesMarkdown: 'feed_url: "https://x/?auth=secret_token_xyz"' };
    assert.equal(resolveExportMarkdown(stale).includes('secret_token_xyz'), false);
    const publicNote = makeSampleNote({ notesMarkdown: '# Stored copy\n' });
    assert.equal(resolveExportMarkdown(publicNote), '# Stored copy\n');
  });

  it('a password-protected show is private even when its URLs look public', () => {
    const authNote = makeSampleNote({ authenticatedFeed: true, notesMarkdown: '# Stored\n' });
    assert.equal(isPrivateNoteSource(authNote), true);
    const md = generateObsidianMarkdown(authNote);
    assert.equal(/audio_url:|feed_url:/.test(md), false);
    assert.equal(md.includes('feeds.example.com'), false);
    assert.notEqual(resolveExportMarkdown(authNote), '# Stored\n');
  });

  it('a private clip quote share has no media URL', () => {
    const clip = { startSec: 125, endSec: 160, title: 'Edge retention', quote: 'Steel matters.' };
    const privateMsg = buildClipQuoteShareMessage(privateNote, clip, { includeAudioUrl: false });
    assert.equal(privateMsg.includes('cdn.example.com'), false);
    assert.match(privateMsg, /Steel matters\./);
    const publicMsg = buildClipQuoteShareMessage(makeSampleNote(), clip, { includeAudioUrl: true });
    assert.match(publicMsg, /Audio: https:\/\/cdn\.example\.com\/audio\/ep-2025-knives\.mp3/);
  });
});

describe('Notes list chips and AI pill (UI-31)', () => {
  const notes = [
    makeSampleNote({ status: 'ready' }),
    makeSampleNote({ status: 'queued' }),
    makeSampleNote({ status: 'processing' }),
    makeSampleNote({ status: 'pending_backfill' }),
    makeSampleNote({ status: 'failed' }),
    makeSampleNote({ status: 'failed' }),
  ];

  it('every note is counted in exactly one chip, and failed notes have their own', () => {
    const counts = countNotesByStatus(notes);
    assert.deepEqual(counts, { all: 6, ready: 1, processing: 3, failed: 2, pendingBackfill: 1 });
    assert.equal(counts.ready + counts.processing + counts.failed, counts.all);
    assert.equal(filterNotesByStatus(notes, 'failed').length, counts.failed);
    assert.equal(filterNotesByStatus(notes, 'processing').length, counts.processing);
    assert.equal(filterNotesByStatus(notes, 'all').length, counts.all);
  });

  it('the AI pill says when AI search needs credits', () => {
    assert.equal(describeAiSearchPill(true, true).label, 'AI');
    assert.equal(describeAiSearchPill(true, false).state, 'needs_credits');
    assert.match(describeAiSearchPill(true, false).label, /needs credits/);
    assert.equal(describeAiSearchPill(false, true).label, 'Local');
  });
});

describe('UI-51 / X20 automatic notes are opt-in and never queue silently', () => {
  const publicEpisode = {
    feedUrl: 'https://feeds.example.com/public.xml',
    mediaUrl: 'https://cdn.example.com/ep.mp3',
  };
  const fundedWallet: NotesWalletState = {
    ...EMPTY_NOTES_WALLET,
    creditKey: SAMPLE_CREDIT_KEY,
    balanceMicros: 5 * MICROS_PER_USD,
    balanceUsd: 5,
  };
  const emptyWallet: NotesWalletState = { ...fundedWallet, balanceMicros: 0, balanceUsd: 0 };

  it('is off for a new install, so listening queues nothing even with credits', () => {
    const prefs = resolveStoredNotesPreferences(null, false);
    assert.equal(prefs.autoCaptureListened, false);
    assert.deepEqual(
      shouldAutoQueueEpisodeForNotes({ wallet: fundedWallet, preferences: prefs, ...publicEpisode }),
      { action: 'skip', reason: 'auto_capture_disabled' }
    );
  });

  it('keeps a stored setting, and keeps auto on for an install that already had credits', () => {
    assert.equal(resolveStoredNotesPreferences({ autoCaptureListened: true }, false).autoCaptureListened, true);
    assert.equal(resolveStoredNotesPreferences({ autoCaptureListened: false }, true).autoCaptureListened, false);
    assert.equal(resolveStoredNotesPreferences({ aiSearchEnabled: false }, true).autoCaptureListened, true);
    assert.equal(resolveStoredNotesPreferences({ aiSearchEnabled: false }, false).autoCaptureListened, false);
    assert.equal(resolveStoredNotesPreferences({ aiSearchEnabled: false }, true).aiSearchEnabled, false);
  });

  it('with auto on and zero credits, skips instead of recording a queued episode', () => {
    const autoOn = { ...DEFAULT_NOTES_PREFERENCES, autoCaptureListened: true };
    assert.deepEqual(
      shouldAutoQueueEpisodeForNotes({ wallet: emptyWallet, preferences: autoOn, ...publicEpisode }),
      { action: 'skip', reason: 'insufficient_credits' }
    );
    assert.equal(
      shouldAutoQueueEpisodeForNotes({ wallet: fundedWallet, preferences: autoOn, ...publicEpisode })
        .action,
      'queue_now'
    );
  });

  it('confirms the cost of the first manual capture only, and never without credits', () => {
    assert.equal(manualCaptureStep({ hasCredits: true, costConfirmed: false }), 'confirm_cost');
    assert.equal(manualCaptureStep({ hasCredits: true, costConfirmed: true }), 'capture');
    assert.equal(manualCaptureStep({ hasCredits: false, costConfirmed: false }), 'capture');
    assert.equal(resolveStoredNotesPreferences(null, true).manualCaptureCostConfirmed, false);
  });
});

describe('Skip Private Feeds uses the shared feed privacy rules', () => {
  const publicAudio = 'https://cdn.example.com/audio.mp3';

  it('treats a token in the feed path as private, for capture and for export', () => {
    const feedUrl = 'https://feeds.example.com/episodes/aB3dE5fG7hJ9kL1mN3pQ5rS7tU9.rss';
    assert.equal(isPrivateEpisodeForNotes({ feedUrl, mediaUrl: publicAudio }), true);
    assert.equal(isPrivateNoteSource({ feedUrl, mediaUrl: publicAudio }), true);
  });

  it('treats a /private/<uuid> feed and a membership host as private', () => {
    const privatePath = 'https://feeds.example.com/private/3f2c9a1e-8b7d-4c6e-9f0a-1b2c3d4e5f60.rss';
    assert.equal(isPrivateEpisodeForNotes({ feedUrl: privatePath, mediaUrl: publicAudio }), true);
    assert.equal(
      isPrivateEpisodeForNotes({ feedUrl: 'https://show.supercast.com/feeds/listener', mediaUrl: publicAudio }),
      true
    );
  });

  it('still lets a plain public feed through', () => {
    assert.equal(
      isPrivateEpisodeForNotes({ feedUrl: 'https://feeds.megaphone.fm/GLT1412515089', mediaUrl: publicAudio }),
      false
    );
  });
});

describe('credits sheet presentation (one native transition at a time)', () => {
  const settle = (state: SheetPresentationState, shown: boolean) => sheetArrived(state, shown);

  it('sends a change at once when the sheet is at rest', () => {
    assert.deepEqual(nextSheetPresentation(SHEET_AT_REST, true), { sent: true, settling: true });
    assert.equal(nextSheetPresentation(SHEET_AT_REST, false), SHEET_AT_REST);
  });

  it('holds a close made before the sheet finished presenting, then dismisses', () => {
    const presenting = nextSheetPresentation(SHEET_AT_REST, true);
    assert.equal(nextSheetPresentation(presenting, false), presenting);
    const shown = settle(presenting, true);
    assert.deepEqual(nextSheetPresentation(shown, false), { sent: false, settling: true });
  });

  it('holds a reopen made during a dismissal, then presents again', () => {
    const shown = settle(nextSheetPresentation(SHEET_AT_REST, true), true);
    const dismissing = nextSheetPresentation(shown, false);
    assert.equal(nextSheetPresentation(dismissing, true), dismissing);
    const hidden = settle(dismissing, false);
    assert.deepEqual(hidden, SHEET_AT_REST);
    assert.deepEqual(nextSheetPresentation(hidden, true), { sent: true, settling: true });
  });

  it('ignores a report that does not match the running transition', () => {
    const presenting = nextSheetPresentation(SHEET_AT_REST, true);
    assert.equal(settle(presenting, false), presenting);
    assert.equal(settle(SHEET_AT_REST, false), SHEET_AT_REST);
  });
});

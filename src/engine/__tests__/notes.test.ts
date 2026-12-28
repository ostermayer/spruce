import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import ts from 'typescript';
// The Archive suite runs with this file; package.json lists the suites npm test runs.
import './archive.test';
import { planNoteFileMoves } from '../notes/noteFilePaths';
import { restoredEpisodeId } from '../notes/archiveRestore';

import {
  applyServerNoteToLocal,
  AUDIO_FP_FULL_THRESHOLD,
  BACKFILL_ESTIMATE_ANONYMOUS_BATCH_SIZE,
  BACKFILL_ESTIMATE_KEYED_BATCH_SIZE,
  AUDIO_FP_SLICE_BYTES,
  BookmarkLike,
  buildNoteFilename,
  buildRerankCandidates,
  canQueueNewNoteJob,
  checkNotesHealthApi,
  computeAudioFingerprintHash,
  computeEpisodeIdHash,
  computeEpisodeKey,
  computePrivateEpisodeKey,
  computePrivateSourceHash,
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
  generateNoteMarkdown,
  getNotesApiUrl,
  getNotesWalletBalanceApi,
  hasUsableCredits,
  isPodcastExcludedFromNotes,
  isPrivateEpisodeForNotes,
  isSameFeedSubscription,
  isTransientAutoCaptureError,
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
  privateSourceUrl,
  queueEpisodeNoteApi,
  renderEpisodeNoteMarkdown,
  resolveUniqueNoteFilename,
  sanitizeAudioClips,
  searchNotesHybridPure,
  searchNotesLocally,
  sha256Hex,
  manualCaptureStep,
  isOlderPaidInstall,
  resolveStoredNotesPreferences,
  shouldAutoQueueEpisodeForNotes,
  stripAdSegmentsFromTranscript,
  toggleExcludedFeedUrl,
  validateClipWindow,
} from '../notes/notesModel';
import { alignedFileKey, resolveAlignedContentHash, resolveFallbackEpisodeAdSegments } from '../playback/smartSkip';
import { DAI_TRACK_ALIGN_VERSION } from '../notes/daiAlignmentRows';
import { DAI_ALIGN_VERSION } from '../playback/daiAlignment';
import {
  archiveEpisodeApi,
  daysUntil,
  DEFAULT_ARCHIVE_MICROS_PER_GB_MONTH,
  DEFAULT_ARCHIVE_PREFERENCES,
  DEFAULT_ARCHIVE_SHARED_MICROS_PER_GB_MONTH,
  DEFAULT_ARCHIVE_SHARED_USD_PER_GB_MONTH,
  DEFAULT_ARCHIVE_USD_PER_GB_MONTH,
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
  NOTES_JOB_POLL_BACKOFF_MS,
  NOTES_SEARCH_TIMEOUT_MS,
  NOTES_WALLET_META_KEY,
  NoteAdSegment,
  nextNotesJobPollDelayMs,
  resolveTopupBounds,
  searchExpandApi,
} from '../notes/notesModel';
import { keyReplacementRisk, ReplacementRisk } from '../notes/creditsDisplay';
import { HybridSearchScheduler, SchedulerClock } from '../notes/hybridSearchScheduler';
import { amountSelection, formatTopupLimitUsd, parseCustomTopupUsd } from '../notes/topupAmount';
import type { createAppStoreService } from '../notes/appStoreService';
import {
  mergePendingTopup,
  PENDING_TOPUP_EXPIRY_GRACE_MS,
  PENDING_TOPUP_SOFT_CAP,
  pendingTopupToResume,
  recoverPendingTopup,
  TopupReconcile,
} from '../notes/pendingTopups';
import {
  countNotesByStatus,
  describeAiSearchPill,
  filterNotesByStatus,
} from '../notes/notesListModel';
import { getNotesCaptureBlock, hasJobInFlight, opensNoteAsIs } from '../notes/noteCapture';
import { buildArchiveStoreInput, buildQueueNotePayload, queueNoteKeys, withPrivateSource } from '../notes/captureKeys';
import {
  backfillEstimateInput,
  captureInputForStoredNote,
  FAILED_NOTE_RECAPTURE_HINT,
  failedNoteRecaptureHint,
  fallbackNoteMediaUrl,
  LibraryEpisodeLink,
  recapturedNote,
  refreshedNoteMediaUrl,
} from '../notes/storedNoteCapture';
import { captureEpisodeKey, restoredEpisodeGuid } from '../notes/archiveIdentity';
import { confirmForWallet, createEpochCounter, EpochCounter } from '../notes/walletEpoch';
import { archiveWalletTag } from '../notes/walletTag';
import { archiveEachInTurn } from '../notes/bulkArchive';
import { libraryNoteResolver, libraryResolverCache } from '../notes/noteLibraryMatch';
import { buildClipQuoteShareMessage, resolveExportMarkdown } from '../notes/noteSharing';
import {
  nextSheetPresentation,
  SHEET_AT_REST,
  sheetArrived,
  SheetPresentationState,
} from '../../components/sheetPresentation';
import { DAI_SPLICE_MARGIN_SEC } from '../playback/daiEdges';
import { DAI_FP_HOP_SEC, encodeFrames } from '../playback/daiFingerprint';
import { buildCut, fakeDecoder, inward, noisy, randomFrames, rng, wireAnchors } from './daiFixtures';

/**
 * No test here reaches a notes server. A test that needs its answers stubs `fetch`; any other
 * call to the notes API (a balance or health refresh a test does not wait for) meets a server
 * that cannot be reached, as when offline. Every other address goes to the test-wide guard
 * (`scripts/test-network-guard.js`).
 */
const NOTES_API_PATH = '/api/notes/';
const guardedFetch = globalThis.fetch;

function isNotesApiCall(input: string | URL | Request): boolean {
  const address = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  try {
    return new URL(address).pathname.startsWith(NOTES_API_PATH);
  } catch {
    return false;
  }
}

before(() => {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (isNotesApiCall(input)) throw new TypeError('Network request failed');
    return guardedFetch(input, init);
  }) as typeof fetch;
});
after(() => {
  globalThis.fetch = guardedFetch;
});

const SAMPLE_CREDIT_KEY =
  'pine_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const SAMPLE_BOLT11 =
  'lnbc50000n1pj9qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9x8gf2tvdw0s3jn54khce6mua7l';
const FIXED_NOW_MS = Date.UTC(2026, 6, 15, 12, 0, 0); // July 15, 2026
/** The sample note's feed, and its library show's. */
const SAMPLE_FEED_URL = 'https://feeds.example.com/culinary-craft.xml';

function makeSampleNote(overrides?: Partial<EpisodeNote>): EpisodeNote {
  const feedUrl = overrides?.feedUrl ?? SAMPLE_FEED_URL;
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

describe('Markdown Generator & Filenames', () => {
  it('renders YAML frontmatter and all 6 canonical sections with timestamps', () => {
    const note = makeSampleNote({
      episodeTitle: 'Episode "Quotes" & Blades',
    });
    const md = generateNoteMarkdown(note);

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
    const safeMd = generateNoteMarkdown(injected);
    assert.equal(safeMd.includes('https://evil.example'), false);
    assert.equal(safeMd.includes('!['), false);
    assert.equal(safeMd.includes('<img'), false);
  });

  it('builds safe Markdown filenames', () => {
    const note = makeSampleNote({
      episodeTitle: 'Knives: Sharp/Clean? *Best* Tools',
    });
    const filename = buildNoteFilename(note);
    assert.equal(filename.endsWith('.md'), true);
    assert.equal(/[<>:"/\\|?*]/.test(filename), false);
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

    // Renders `## Your Bookmarks` in Markdown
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
    assert.ok(generateNoteMarkdown(existingNote).includes('## TL;DR'));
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

    // Private feeds are sent by default (ADR-031); the switch still blocks them when on.
    assert.equal(DEFAULT_NOTES_PREFERENCES.skipPrivateFeeds, false);
    const decision = shouldAutoQueueEpisodeForNotes({
      wallet: fundedWallet,
      preferences: { ...DEFAULT_NOTES_PREFERENCES, skipPrivateFeeds: true },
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

  it('prevents Markdown filename collisions for distinct episodes sharing identical date, show & title', () => {
    const base = buildNoteFilename({
      podcastTitle: 'Daily News',
      episodeTitle: 'Morning Update',
      publishedAt: Date.UTC(2025, 4, 10),
      episodeKey: 'a'.repeat(64),
    });
    const epAKey = 'a'.repeat(64);
    const epBKey = 'b'.repeat(64);

    // Same episode owns the base filename -> keeps exact filename
    assert.equal(
      resolveUniqueNoteFilename(base, epAKey, `---\nepisode_key: "${epAKey}"\n---`),
      base
    );

    // Different episode already occupies base filename -> gets deterministic suffix instead of overwriting!
    const collided = resolveUniqueNoteFilename(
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
      fetchImpl: mockFetch,
    });
    assert.equal(sawLookupAuthHeader, undefined);
    assert.deepEqual(lookupBody, { audioHash, episodeKey, acceptsPartial: true, acceptsRedo: true });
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

  it('strips ad cues from transcripts, Markdown exports, and local search while preserving adSegments (#161)', () => {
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

    const md = generateNoteMarkdown(noteWithRawAds);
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

  it('pins fallback pricing to live 4.2x server rates and tolerates servers omitting margin fields', async () => {
    assert.equal(DEFAULT_NOTES_PRICING.estPerHourAudioUsd, 0.091758);
    assert.equal(DEFAULT_NOTES_PRICING.estPerHourWithTranscriptUsd, 0.041358);
    assert.equal(DEFAULT_NOTES_PRICING.cacheHitUsd, 0.045879);
    assert.equal(DEFAULT_NOTES_PRICING.searchUsd, 0.002982);
    assert.equal(DEFAULT_NOTES_PRICING.archiveMicrosPerGbMonth, 120_000);
    assert.equal(DEFAULT_NOTES_PRICING.archiveUsdPerGbMonth, 0.12);
    assert.equal(DEFAULT_ARCHIVE_MICROS_PER_GB_MONTH, 120_000);
    assert.equal(DEFAULT_ARCHIVE_USD_PER_GB_MONTH, 0.12);
    assert.equal(DEFAULT_ARCHIVE_SHARED_MICROS_PER_GB_MONTH, 60_000);
    assert.equal(DEFAULT_ARCHIVE_SHARED_USD_PER_GB_MONTH, 0.06);
    assert.equal(DEFAULT_NOTES_PRICING.archiveGraceDays, 7);
    assert.equal('marginPct' in DEFAULT_NOTES_PRICING, false);

    // Prices unlike any default, so a field read from the wrong name falls back and fails
    // (1.0.3 review: Astra F14).
    const health = await checkNotesHealthApi(
      undefined,
      makeMockFetch(() => ({
        status: 200,
        body: {
          ok: true,
          ready: true,
          pricing: {
            estPerHourAudioUsd: 0.09111,
            estTranscriptOnlyUsd: 0.03222,
            estCachedPerHourUsd: 0.04555,
            searchUsd: 0.003333,
            archiveUsdPerGbMonth: 0.13,
          },
        },
      }))
    );
    assert.equal(health.configured, true);
    assert.equal(health.pricing.marginPct, undefined);
    assert.equal(health.pricing.estPerHourAudioUsd, 0.09111);
    assert.equal(health.pricing.estPerHourWithTranscriptUsd, 0.03222);
    assert.equal(health.pricing.cacheHitUsd, 0.04555);
    assert.equal(health.pricing.searchUsd, 0.003333);
    assert.equal(health.pricing.archiveMicrosPerGbMonth, 130_000);
    assert.equal(health.pricing.archiveGraceDays, 7);
  });

  it('reads a micros-only price list under the server field names (1.0.3 review: Astra F14)', async () => {
    const health = await checkNotesHealthApi(
      undefined,
      makeMockFetch(() => ({
        status: 200,
        body: {
          ok: true,
          ready: true,
          pricing: {
            estPerHourAudioMicros: 91_110,
            estTranscriptOnlyMicros: 32_220,
            estCachedPerHourMicros: 45_550,
            estSearchMicros: 3_333,
            archiveMicrosPerGbMonth: 130_000,
          },
        },
      }))
    );
    assert.equal(health.pricing.estPerHourAudioUsd, 0.09111);
    assert.equal(health.pricing.estPerHourWithTranscriptUsd, 0.03222);
    assert.equal(health.pricing.cacheHitUsd, 0.04555);
    assert.equal(health.pricing.searchUsd, 0.003333);
    assert.equal(health.pricing.archiveMicrosPerGbMonth, 130_000);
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
  /** The server bills decimal gigabytes (`BYTES_PER_DECIMAL_GB` in the server's cacheStore.mjs). */
  const GB = 1_000_000_000;
  const GIB = 1024 * 1024 * 1024;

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
    assert.equal(formatArchiveSize(1.25 * 1000 * GB), '1.25 TB');
    assert.equal(estimateArchiveMonthlyMicros(GB), 120_000);
    assert.equal(estimateArchiveMonthlyMicros(GB, 120_000, true), 60_000);
    // The server's charge for one binary gibibyte (1.0.3 review: Astra F11).
    assert.equal(formatArchiveSize(GIB), '1.07 GB');
    assert.equal(estimateArchiveMonthlyMicros(GIB), 128_850);
    assert.equal(estimateArchiveMonthlyMicros(GIB, 120_000, true), 64_425);
    assert.equal(estimateArchiveMonthlyMicros(0), 0);
    assert.equal(formatArchiveMonthlyCost(0), '$0.00/mo');
    assert.equal(formatArchiveMonthlyCost(120_000), '$0.12/mo');
    assert.equal(formatArchiveMonthlyCost(60_000), '$0.06/mo');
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
            graceDays: 7,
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

  it('never sends the address of a show saved with a login, even with a plain feed URL', () => {
    const note = makeSampleNote({ transcriptUrl: 'https://transcripts.example.org/t.vtt' });
    const episodeIdHash = computeEpisodeIdHash(note.episodeGuid);
    const tokenFeedKeys = queueNoteKeys({ ...note, feedUrl: privateEp.feedUrl }, {});
    assert.deepEqual(tokenFeedKeys, privateQueueKeys({ ...note, feedUrl: privateEp.feedUrl }));
    assert.equal(tokenFeedKeys.sourceHash, computePrivateSourceHash(privateEp.feedUrl));

    const accesses: { username?: string; hasPassword?: boolean; isImportedMedia?: boolean }[] = [
      { username: 'listener' },
      { hasPassword: true },
      { isImportedMedia: true },
    ];
    for (const access of accesses) {
      const keys = queueNoteKeys(note, access);
      // The same form as any other private feed, its source being the feed URL and saved username.
      const expected = privateQueueKeys(note, access.username);
      assert.deepEqual(keys, expected);
      const payload = buildQueueNotePayload(note, keys);
      assert.equal(payload.episodeKey, expected.serverEpisodeKey);
      assert.equal(payload.sourceHash, computePrivateSourceHash(privateSourceUrl(note.feedUrl, note.mediaUrl, access.username)));
      assert.equal(payload.episodeIdHash, episodeIdHash);
      assert.equal(payload.feedUrl, undefined);
      assert.equal(payload.guid, undefined);
      assert.equal('transcriptUrl' in payload, false);
      assert.equal('guid' in payload, false);
      assert.ok(!JSON.stringify(payload).includes('feeds.example.com'));
    }
  });

  it('sends a public feed without a saved login, keyed by feed and guid', () => {
    const note = makeSampleNote();
    const keys = queueNoteKeys(note, { username: '  ' });
    assert.equal(keys.publicFeedUrl, note.feedUrl);
    assert.equal(keys.serverEpisodeKey, note.episodeKey);
    assert.equal(buildQueueNotePayload(note, keys).feedUrl, note.feedUrl);
  });

  // Retry and backfill both capture a stored note through `captureInputForStoredNote`.
  describe('Retry and backfill of a stored note', () => {
    const savedLoginShow = { id: 'local_pod_1', feedUrl: SAMPLE_FEED_URL, isImportedMedia: false, settings: { username: 'listener', hasPassword: true } };

    it('take the saved login from the library show, so the feed URL is never sent', () => {
      const note = makeSampleNote({ status: 'failed' });
      const input = captureInputForStoredNote(note, savedLoginShow);
      assert.equal(input.username, 'listener');
      assert.equal(input.hasPassword, true);
      assert.equal(getNotesCaptureBlock(input, { skipPrivateFeeds: false }), null);
      const keys = queueNoteKeys(note, input);
      assert.equal(keys.publicFeedUrl, undefined);
      assert.deepEqual(keys, privateQueueKeys(note, 'listener'));
      const payload = buildQueueNotePayload(note, keys);
      assert.equal(payload.feedUrl, undefined);
      assert.equal(payload.guid, undefined);
    });

    it('keep a feed the note recorded as private, after its show left the library', () => {
      const note = makeSampleNote({ status: 'failed', isPrivateFeed: true });
      const input = captureInputForStoredNote(note, undefined);
      assert.equal(input.isPrivateFeed, true);
      assert.equal(getNotesCaptureBlock(input, { skipPrivateFeeds: true }), 'private_feed');
      const keys = queueNoteKeys(note, input);
      assert.equal(keys.publicFeedUrl, undefined);
      assert.deepEqual(keys, privateQueueKeys(note));
      const payload = buildQueueNotePayload(note, keys);
      assert.equal(payload.feedUrl, undefined);
      assert.equal(payload.guid, undefined);
      // The note's own record decides even when the access given says nothing.
      assert.equal(queueNoteKeys(note, {}).publicFeedUrl, undefined);
    });

    it('treat a note made before the record as today: library login first, then the URLs', () => {
      const older = makeSampleNote({ status: 'failed' });
      assert.equal(older.isPrivateFeed, undefined);
      const gone = captureInputForStoredNote(older, undefined);
      assert.equal(queueNoteKeys(older, gone).publicFeedUrl, older.feedUrl);
      // A note recorded as public still follows a login its show gained later.
      const recordedPublic = makeSampleNote({ status: 'failed', isPrivateFeed: false });
      const withLogin = captureInputForStoredNote(recordedPublic, savedLoginShow);
      assert.equal(queueNoteKeys(recordedPublic, withLogin).publicFeedUrl, undefined);
    });

    it('are blocked for a saved-login show when Skip Private Feeds is on', () => {
      const failed = captureInputForStoredNote(makeSampleNote({ status: 'failed' }), savedLoginShow);
      const pending = captureInputForStoredNote(
        makeSampleNote({ status: 'pending_backfill' }),
        { id: 'local_pod_1', feedUrl: SAMPLE_FEED_URL, isImportedMedia: false, settings: { hasPassword: true } }
      );
      assert.equal(getNotesCaptureBlock(failed, { skipPrivateFeeds: true }), 'private_feed');
      assert.equal(getNotesCaptureBlock(pending, { skipPrivateFeeds: true }), 'private_feed');
    });

    it('keep the URL-only rule for a show no longer in the library', () => {
      const publicNote = makeSampleNote({ status: 'failed' });
      const publicInput = captureInputForStoredNote(publicNote, undefined);
      assert.equal(getNotesCaptureBlock(publicInput, { skipPrivateFeeds: true }), null);
      assert.equal(queueNoteKeys(publicNote, publicInput).publicFeedUrl, publicNote.feedUrl);

      const tokenInput = captureInputForStoredNote(makeSampleNote({ feedUrl: privateEp.feedUrl }), undefined);
      assert.equal(getNotesCaptureBlock(tokenInput, { skipPrivateFeeds: true }), 'private_feed');
    });

    it('compute the private key the first capture sent', () => {
      // A live capture's input, as `buildCaptureInputFromStoreEpisode` makes it (guid or episode ID).
      const live = {
        episodeId: 'ep-77',
        podcastTitle: 'Members Only',
        episodeTitle: 'Bonus',
        feedUrl: privateEp.feedUrl,
        episodeGuid: 'ep-77',
        mediaUrl: 'https://private.example.com/dl.php?ep=77&tok=t',
        username: '',
        hasPassword: false,
        isImportedMedia: false,
      };
      const stub = createLocalEpisodeNoteStub(live);
      const first = queueNoteKeys(stub, live);
      const stored = { ...stub, status: 'failed' as const, isPrivateFeed: true };
      const retry = queueNoteKeys(stored, captureInputForStoredNote(stored, undefined));
      assert.deepEqual(retry, first);
      assert.equal(retry.sourceHash, computePrivateSourceHash(privateEp.feedUrl));
    });

    it('copy every field the old inline inputs sent', () => {
      const note = makeSampleNote({ transcriptUrl: 'https://transcripts.example.org/t.vtt', artworkUrl: 'https://img.example.com/a.jpg' });
      const input = captureInputForStoredNote(note, undefined);
      for (const field of [
        'episodeId', 'podcastId', 'podcastTitle', 'episodeTitle', 'artworkUrl', 'feedUrl', 'episodeGuid',
        'mediaUrl', 'transcriptUrl', 'publishedAt', 'listenedAt', 'durationSec',
      ] as const) {
        assert.equal(input[field], note[field], field);
      }
    });
  });
});

/**
 * The `/queue` keys of a private note: its source is its feed with the show's saved username,
 * else its audio link.
 */
function privateQueueKeys(note: Pick<EpisodeNote, 'feedUrl' | 'mediaUrl' | 'episodeGuid'>, username?: string) {
  const key = computePrivateEpisodeKey({
    mediaUrl: note.mediaUrl,
    guid: note.episodeGuid,
    sourceUrl: privateSourceUrl(note.feedUrl, note.mediaUrl, username),
  });
  return {
    serverEpisodeKey: key.episodeKey,
    sourceHash: key.sourceHash,
    ...(key.episodeIdHash ? { episodeIdHash: key.episodeIdHash } : {}),
  };
}

describe('Private feed episode key v2 (sourceHash, episodeIdHash)', () => {
  // Two episodes of one private feed whose audio links differ only in the query.
  const EPISODE_ONE = 'https://private.example.com/download.php?episode=1&token=abc';
  const EPISODE_TWO = 'https://private.example.com/download.php?episode=2&token=abc';
  const CANONICAL_MEDIA = 'https://private.example.com/download.php';
  const FEED_A = 'https://members.example.com/feed.xml?token=listener-a';
  const FEED_B = 'https://members.example.com/feed.xml?token=listener-b';

  it('follows the server contract exactly', () => {
    const gid = computeEpisodeIdHash('  private-guid-1  ');
    assert.equal(gid, sha256Hex('pine-guid-v1|private-guid-1'));
    const src = computePrivateSourceHash(FEED_A);
    assert.equal(src, sha256Hex('pine-src-v1|members.example.com/feed.xml?token=listener-a'));
    assert.deepEqual(computePrivateEpisodeKey({ mediaUrl: EPISODE_ONE, guid: ' private-guid-1 ', sourceUrl: FEED_A }), {
      episodeKey: sha256Hex(`pine-ep-v2|src:${src}|media:${CANONICAL_MEDIA}|gid:${gid}`),
      sourceHash: src,
      episodeIdHash: gid,
    });
    assert.deepEqual(computePrivateEpisodeKey({ mediaUrl: EPISODE_ONE, guid: '  ', sourceUrl: FEED_A }), {
      episodeKey: sha256Hex(`pine-ep-v2|src:${src}|media:${CANONICAL_MEDIA}`),
      sourceHash: src,
    });
    // Feed and guid still win; the v1 media-only form is unchanged for older copies.
    const feed = { feedUrl: 'https://feeds.example.com/show', guid: 'ep-1' };
    assert.equal(computeEpisodeKey({ ...feed, mediaUrl: EPISODE_ONE }), computeEpisodeKey(feed));
    assert.equal(computeEpisodeKey({ mediaUrl: EPISODE_ONE }), sha256Hex(`pine-ep-v1|media:${CANONICAL_MEDIA}`));
  });

  it('reads the source as the listener subscribed: token, path and query exactly, scheme and host case not', () => {
    const exact = 'HTTPS://Members.Example.COM:8443/Feed.xml?Token=AbC&b=2#latest';
    assert.equal(computePrivateSourceHash(exact), sha256Hex('pine-src-v1|members.example.com:8443/Feed.xml?Token=AbC&b=2'));
    const same = ['http://members.example.com:8443/Feed.xml?Token=AbC&b=2', '  https://MEMBERS.example.com:8443/Feed.xml?Token=AbC&b=2  '];
    for (const url of same) assert.equal(computePrivateSourceHash(url), computePrivateSourceHash(exact), url);
    const different = [
      'https://members.example.com:8443/Feed.xml?Token=abc&b=2',
      'https://members.example.com:8443/feed.xml?Token=AbC&b=2',
      'https://members.example.com/Feed.xml?Token=AbC&b=2',
      'https://members.example.com:8443/Feed.xml?b=2&Token=AbC',
      'https://members.example.com:8443/Feed.xml',
    ];
    for (const url of different) assert.notEqual(computePrivateSourceHash(url), computePrivateSourceHash(exact), url);
    // Userinfo is a login: kept exactly, while the host after it still ignores case.
    assert.equal(computePrivateSourceHash('https://Ann:Pw@HOST.example.com/f'), sha256Hex('pine-src-v1|Ann:Pw@host.example.com/f'));
    assert.notEqual(computePrivateSourceHash('https://ann:pw@host.example.com/f'), computePrivateSourceHash('https://Ann:Pw@host.example.com/f'));
    assert.equal(computePrivateSourceHash('https://HOST.example.com?token=Z'), sha256Hex('pine-src-v1|host.example.com?token=Z'));
  });

  it('takes the feed as the source, else the full audio link', () => {
    assert.equal(privateSourceUrl(FEED_A, EPISODE_ONE), FEED_A);
    assert.equal(privateSourceUrl(`  ${FEED_A} `, EPISODE_ONE), FEED_A);
    for (const none of [undefined, '', '   ']) assert.equal(privateSourceUrl(none, EPISODE_ONE), EPISODE_ONE);
    // Without a feed the token in the audio link keeps the key secret.
    const byAudio = (mediaUrl: string) => computePrivateEpisodeKey({ mediaUrl, guid: 'g', sourceUrl: privateSourceUrl('', mediaUrl) });
    assert.notEqual(byAudio(EPISODE_ONE).episodeKey, byAudio(EPISODE_ONE.replace('token=abc', 'token=xyz')).episodeKey);
  });

  it('keeps apart query-only episodes, two subscribers, and a feed whose token rotated', () => {
    const key = (mediaUrl: string, guid: string, sourceUrl: string) =>
      computePrivateEpisodeKey({ mediaUrl, guid, sourceUrl }).episodeKey;
    assert.notEqual(key(EPISODE_ONE, 'private-guid-1', FEED_A), key(EPISODE_TWO, 'private-guid-2', FEED_A));
    assert.notEqual(key(EPISODE_ONE, 'private-guid-1', FEED_A), key(EPISODE_ONE, 'private-guid-1', FEED_B));
    assert.equal(computeEpisodeKey({ mediaUrl: EPISODE_ONE }), computeEpisodeKey({ mediaUrl: EPISODE_TWO }));
  });

  it('cannot be worked out from the audio path and guid without the feed address', () => {
    const victim = computePrivateEpisodeKey({ mediaUrl: EPISODE_ONE, guid: 'private-guid-1', sourceUrl: FEED_A });
    const gid = computeEpisodeIdHash('private-guid-1');
    const guesses = [
      computeEpisodeKey({ mediaUrl: EPISODE_ONE }),
      sha256Hex(`pine-ep-v2|media:${CANONICAL_MEDIA}|gid:${gid}`),
      computePrivateEpisodeKey({ mediaUrl: EPISODE_ONE, guid: 'private-guid-1', sourceUrl: 'https://members.example.com/feed.xml' }).episodeKey,
      computePrivateEpisodeKey({ mediaUrl: EPISODE_ONE, guid: 'private-guid-1', sourceUrl: CANONICAL_MEDIA }).episodeKey,
    ];
    for (const guess of guesses) assert.notEqual(guess, victim.episodeKey);
  });

  it('sends the source hash and leaves episodeIdHash out of the /queue and /archive/store bodies without a guid', () => {
    const access = { hasPassword: true };
    const note = makeSampleNote({ episodeGuid: '', mediaUrl: EPISODE_ONE, episodeKey: 'a'.repeat(64) });
    const keys = queueNoteKeys(note, access);
    const expected = computePrivateEpisodeKey({ mediaUrl: EPISODE_ONE, sourceUrl: note.feedUrl });
    assert.deepEqual(keys, { serverEpisodeKey: expected.episodeKey, sourceHash: expected.sourceHash });
    const queueBody = buildQueueNotePayload(note, keys);
    const archiveBody = buildArchiveStoreInput({ ...access, feedUrl: note.feedUrl, episodeGuid: '  ', mediaUrl: EPISODE_ONE });
    for (const body of [queueBody, archiveBody]) {
      assert.equal('episodeIdHash' in body, false);
      assert.equal(JSON.stringify(body).includes('episodeIdHash'), false);
      assert.equal(body.sourceHash, expected.sourceHash);
      assert.equal(body.episodeKey, expected.episodeKey);
      assert.ok(!JSON.stringify(body).includes('feeds.example.com'));
    }
  });

  it('sends no private hash for a public feed', () => {
    const note = makeSampleNote();
    const queueBody = buildQueueNotePayload(note, queueNoteKeys(note, {}));
    const archiveBody = buildArchiveStoreInput({ feedUrl: note.feedUrl, episodeGuid: note.episodeGuid, mediaUrl: note.mediaUrl });
    for (const body of [queueBody, archiveBody]) {
      assert.equal('episodeIdHash' in body, false);
      assert.equal('sourceHash' in body, false);
      assert.equal(body.guid, note.episodeGuid);
      assert.equal(body.episodeKey, note.episodeKey);
    }
  });
});

describe('Backfill quotes use the key and transcript rule of the capture', () => {
  const TRANSCRIPT = 'https://transcripts.example.org/t.vtt';
  const tokenFeed = 'https://www.patreon.com/rss/creator?auth=secret_token_xyz';
  const savedLoginShow = { id: 'local_pod_1', feedUrl: SAMPLE_FEED_URL, isImportedMedia: false, settings: { username: 'listener', hasPassword: true } };
  /** The key and transcript link a backfill capture of the stored note sends to `/queue`. */
  const queuedBody = (note: EpisodeNote, show: typeof savedLoginShow | undefined) =>
    buildQueueNotePayload(note, queueNoteKeys(note, captureInputForStoredNote(note, show)));

  it('quotes a private note under its private key, without its transcript link', () => {
    const cases: [EpisodeNote, typeof savedLoginShow | undefined][] = [
      [makeSampleNote({ status: 'pending_backfill', transcriptUrl: TRANSCRIPT }), savedLoginShow],
      [makeSampleNote({ status: 'pending_backfill', transcriptUrl: TRANSCRIPT, isPrivateFeed: true }), undefined],
      [makeSampleNote({ status: 'pending_backfill', transcriptUrl: TRANSCRIPT, feedUrl: tokenFeed }), undefined],
    ];
    for (const [note, show] of cases) {
      const quoted = backfillEstimateInput(note, show);
      const body = queuedBody(note, show);
      assert.deepEqual(quoted, { episodeKey: body.episodeKey, durationSec: note.durationSec, hasTranscriptUrl: false });
      assert.equal(quoted.episodeKey, privateQueueKeys(note, show?.settings.username).serverEpisodeKey);
      assert.notEqual(quoted.episodeKey, note.episodeKey, 'not the on-device key');
      assert.equal('transcriptUrl' in body, false);
    }
  });

  it('quotes a public note under its feed key, with the transcript link /queue sends', () => {
    const note = makeSampleNote({ status: 'pending_backfill', transcriptUrl: TRANSCRIPT });
    assert.deepEqual(backfillEstimateInput(note, undefined), { episodeKey: note.episodeKey, durationSec: 3600, hasTranscriptUrl: true });
    assert.equal(queuedBody(note, undefined).transcriptUrl, TRANSCRIPT);
    const noTranscript = makeSampleNote({ status: 'pending_backfill' });
    assert.equal(backfillEstimateInput(noTranscript, undefined).hasTranscriptUrl, false);
  });

  it('quotes a public note without a guid under its audio key and without a transcript link, as it is sent', () => {
    const note = makeSampleNote({ status: 'pending_backfill', episodeGuid: '', transcriptUrl: TRANSCRIPT });
    const quoted = backfillEstimateInput(note, undefined);
    assert.equal(quoted.episodeKey, computeEpisodeKey({ mediaUrl: note.mediaUrl }));
    assert.equal(quoted.episodeKey, queuedBody(note, undefined).episodeKey);
    assert.equal(quoted.hasTranscriptUrl, false);
  });
});

describe('Private URLs never leave the device in exports or shares (E81, E82)', () => {
  const privateNote = makeSampleNote({
    feedUrl: 'https://www.patreon.com/rss/creator?auth=secret_token_xyz',
    mediaUrl: 'https://cdn.example.com/private.mp3?token=abc123',
  });

  it('writes a domain-separated private Markdown key and preserves the public key', () => {
    const expected = 'private-v1:' + sha256Hex('pine-note-export-v1|' + privateNote.episodeKey);
    for (const note of [
      privateNote,
      makeSampleNote({ episodeKey: privateNote.episodeKey, authenticatedFeed: true }),
      makeSampleNote({ episodeKey: privateNote.episodeKey, isPrivateFeed: true }),
      makeSampleNote({ episodeKey: privateNote.episodeKey, privateSourceHash: 'c'.repeat(64) }),
    ]) {
      const legacy = 'episode_key: "' + note.episodeKey + '"';
      const md = resolveExportMarkdown({ ...note, notesMarkdown: legacy });
      assert.ok(!md.includes(note.episodeKey));
      assert.ok(md.includes('episode_key: "' + expected + '"'));
      assert.ok(!generateBulkMarkdownDigest([note]).includes(note.episodeKey));
    }
    const published = makeSampleNote({ episodeKey: privateNote.episodeKey });
    assert.ok(generateNoteMarkdown(published).includes('episode_key: "' + published.episodeKey + '"'));
  });

  it('checks private Markdown ownership in frontmatter alone, even on a suffixed name', () => {
    const key = 'a'.repeat(64);
    const other = 'a'.repeat(63) + 'b';
    const marker = (value: string) => 'episode_key: "' + value + '"';
    const name = 'News (aaaaaa).md';
    const otherFile = '---\n' + marker(other) + '\n---\n\n' + marker(key);
    assert.notEqual(resolveUniqueNoteFilename('News.md', key, otherFile), 'News.md');
    assert.notEqual(resolveUniqueNoteFilename(name, key, '---\n' + marker(other) + '\n---'), name);
    const derived = 'private-v1:' + sha256Hex('pine-note-export-v1|' + key);
    assert.equal(resolveUniqueNoteFilename(name, key, '---\r\n' + marker(derived) + '\r\n---\r\n'), name);
    assert.notEqual(resolveUniqueNoteFilename(name, key, '---\n' + marker(other) + '\n' + marker(derived) + '\n---'), name);
  });

  it('Markdown export omits private feed and audio URLs', () => {
    assert.equal(isPrivateNoteSource(privateNote), true);
    const md = generateNoteMarkdown(privateNote);
    assert.equal(md.includes('secret_token_xyz'), false);
    assert.equal(md.includes('token=abc123'), false);
    assert.equal(/audio_url:|feed_url:/.test(md), false);
    assert.match(md, /episode_key: /);

    const publicMd = generateNoteMarkdown(makeSampleNote());
    assert.match(publicMd, /feed_url: "https:\/\/feeds\.example\.com\/culinary-craft\.xml"/);
  });

  it('stale stored Markdown with private URLs is regenerated before export', () => {
    const stale = { ...privateNote, notesMarkdown: 'feed_url: "https://x/?auth=secret_token_xyz"' };
    assert.equal(resolveExportMarkdown(stale).includes('secret_token_xyz'), false);
    const publicNote = makeSampleNote({ notesMarkdown: '# Stored copy\n' });
    assert.equal(resolveExportMarkdown(publicNote), '# Stored copy\n');
  });

  it('a note recorded as private keeps its URLs out, and the record itself is never exported', () => {
    const note = makeSampleNote({ isPrivateFeed: true, notesMarkdown: '# Stored\n' });
    assert.equal(isPrivateNoteSource(note), true);
    const md = generateNoteMarkdown(note);
    assert.equal(/audio_url:|feed_url:/.test(md), false);
    assert.equal(md.includes('feeds.example.com'), false);
    assert.equal(/private_feed|privatefeed/i.test(md), false);
    assert.equal(/private_feed|privatefeed/i.test(resolveExportMarkdown(note)), false);
    const publicMd = generateNoteMarkdown(makeSampleNote({ isPrivateFeed: false }));
    assert.equal(/private_feed|privatefeed/i.test(publicMd), false);
  });

  it('a password-protected show is private even when its URLs look public', () => {
    const authNote = makeSampleNote({ authenticatedFeed: true, notesMarkdown: '# Stored\n' });
    assert.equal(isPrivateNoteSource(authNote), true);
    const md = generateNoteMarkdown(authNote);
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

  it('stays off after an iOS reinstall: a keychain key without notes on disk is not an older install', () => {
    const reinstall = isOlderPaidInstall({ hasCreditKey: true, storedNoteCount: 0 });
    assert.equal(reinstall, false);
    assert.equal(resolveStoredNotesPreferences(null, reinstall).autoCaptureListened, false);
  });

  it('keeps auto on for an older install with a key and notes, and never without a key', () => {
    const legacy = isOlderPaidInstall({ hasCreditKey: true, storedNoteCount: 3 });
    assert.equal(legacy, true);
    assert.equal(resolveStoredNotesPreferences(null, legacy).autoCaptureListened, true);
    assert.equal(isOlderPaidInstall({ hasCreditKey: false, storedNoteCount: 3 }), false);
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

  it('defaults libraryView to folders and keeps a valid saved view', () => {
    assert.equal(resolveStoredNotesPreferences(null, false).libraryView, 'folders');
    assert.equal(
      resolveStoredNotesPreferences({ aiSearchEnabled: true }, false).libraryView,
      'folders'
    );
    assert.equal(
      resolveStoredNotesPreferences(
        { libraryView: 'invalid' as unknown as 'folders' },
        false
      ).libraryView,
      'folders'
    );
    const saved = resolveStoredNotesPreferences({ libraryView: 'tree' }, false);
    const roundTripped = resolveStoredNotesPreferences(
      JSON.parse(JSON.stringify(saved)),
      false
    );
    assert.equal(roundTripped.libraryView, 'tree');
  });

  it('defaults editorMode to rich and survives a save and load round trip', () => {
    assert.equal(resolveStoredNotesPreferences(null, false).editorMode, 'rich');
    assert.equal(
      resolveStoredNotesPreferences(
        { editorMode: 'invalid' as unknown as 'rich' },
        false
      ).editorMode,
      'rich'
    );
    const saved = resolveStoredNotesPreferences({ editorMode: 'markdown' }, false);
    const roundTripped = resolveStoredNotesPreferences(
      JSON.parse(JSON.stringify(saved)),
      false
    );
    assert.equal(roundTripped.editorMode, 'markdown');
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

describe('Private source of a show saved with a login', () => {
  const FEED = 'https://feeds.example.com/members.xml';
  const MEDIA = 'https://cdn.example.com/a.mp3';

  it("adds the saved username to the feed address's userinfo", () => {
    assert.equal(privateSourceUrl(FEED, MEDIA, 'listener'), 'https://listener@feeds.example.com/members.xml');
    // Lowercased, as the host is: two devices that saved "Dan" and "dan" share one source.
    assert.equal(privateSourceUrl(FEED, MEDIA, ' Listener '), 'https://listener@feeds.example.com/members.xml');
    assert.equal(privateSourceUrl(` ${FEED} `, MEDIA, '  listener '), 'https://listener@feeds.example.com/members.xml');
    assert.equal(
      privateSourceUrl(FEED, MEDIA, 'me@home.example:x/y'),
      'https://me%40home.example%3Ax%2Fy@feeds.example.com/members.xml',
      'percent-encoded'
    );
    for (const none of [undefined, '', '   ']) assert.equal(privateSourceUrl(FEED, MEDIA, none), FEED);
    // An address with its own userinfo already names its login.
    const ownLogin = 'https://ann:pw@feeds.example.com/members.xml';
    assert.equal(privateSourceUrl(ownLogin, MEDIA, 'listener'), ownLogin);
    // An @ in the path or query is not userinfo.
    const atInQuery = 'https://feeds.example.com/m.xml?u=a@b';
    assert.equal(privateSourceUrl(atInQuery, MEDIA, 'listener'), 'https://listener@feeds.example.com/m.xml?u=a@b');
    assert.equal(privateSourceUrl('', MEDIA, 'listener'), MEDIA, 'no feed: the full audio link');
  });

  it('keys a login show apart from the same feed without one, and apart per username', () => {
    const note = makeSampleNote();
    const withoutLogin = queueNoteKeys({ ...note, isPrivateFeed: true }, {});
    const listener = queueNoteKeys(note, { username: 'listener' });
    const someone = queueNoteKeys(note, { username: 'someone' });
    assert.notEqual(listener.serverEpisodeKey, withoutLogin.serverEpisodeKey);
    assert.notEqual(listener.sourceHash, withoutLogin.sourceHash);
    assert.notEqual(listener.serverEpisodeKey, someone.serverEpisodeKey);
    assert.equal(listener.episodeIdHash, withoutLogin.episodeIdHash);
    // The password is never read, so a password-only login keeps the feed as its source.
    assert.deepEqual(queueNoteKeys(note, { hasPassword: true }), withoutLogin);
  });
});

describe('A guid of spaces is no guid in /queue', () => {
  const TRANSCRIPT = 'https://transcripts.example.org/t.vtt';

  it('sends neither feed, guid nor transcript link, under the audio key the server computes', () => {
    const note = makeSampleNote({ episodeGuid: '   ', transcriptUrl: TRANSCRIPT });
    const audioKey = computeEpisodeKey({ mediaUrl: note.mediaUrl });
    assert.equal(note.episodeKey, audioKey, 'the local key trims the guid too');
    const keys = queueNoteKeys(note, {});
    assert.equal(keys.serverEpisodeKey, audioKey);
    const payload = buildQueueNotePayload(note, keys);
    assert.equal(payload.feedUrl, undefined);
    assert.equal(payload.guid, undefined);
    assert.equal('transcriptUrl' in payload, false);
  });

  it('sends a padded guid trimmed, with the feed key it belongs to', () => {
    const note = makeSampleNote({ episodeGuid: ' ep-1 ', transcriptUrl: TRANSCRIPT });
    const payload = buildQueueNotePayload(note, queueNoteKeys(note, {}));
    assert.equal(payload.guid, 'ep-1');
    assert.equal(payload.episodeKey, computeEpisodeKey({ feedUrl: note.feedUrl, guid: 'ep-1' }));
    assert.equal(payload.transcriptUrl, TRANSCRIPT);
  });
});

describe('Backfill quotes ask in the largest batches the server quotes', () => {
  const keyOf = (n: number) => n.toString(16).padStart(64, '0');
  const CACHED_MICROS = 500;
  const FRESH_MICROS = 1_000;
  const episodesOf = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ episodeKey: keyOf(i + 1), durationSec: 600 }));
  /** The server's caps (notes-server/server.mjs): 100 for a wallet it holds, else 10; the first of each batch cached. */
  const quoteServer = (sizes: number[], walletKnown: boolean) =>
    makeMockFetch((_url, init) => {
      const { episodes } = JSON.parse(init?.body ?? '{}') as { episodes: { episodeKey: string }[] };
      sizes.push(episodes.length);
      const keyed = Boolean(init?.headers?.Authorization) && walletKnown;
      if (episodes.length > (keyed ? 100 : 10)) return { status: 400, body: { error: 'TOO_MANY_EPISODES' } };
      const perEpisode = episodes.map((ep, i) => ({
        episodeKey: ep.episodeKey,
        cached: i === 0,
        estimatedMicros: i === 0 ? CACHED_MICROS : FRESH_MICROS,
      }));
      const total = perEpisode.reduce((sum, ep) => sum + ep.estimatedMicros, 0);
      return { status: 200, body: { totalEstimatedMicros: total, cachedCount: 1, freshCount: episodes.length - 1, perEpisode } };
    });

  it('asks with a credit key in batches of the keyed cap, 100', async () => {
    const sizes: number[] = [];
    const episodes = episodesOf(250);
    const result = await estimateBackfillApi({ episodes, creditKey: SAMPLE_CREDIT_KEY, fetchImpl: quoteServer(sizes, true) });
    assert.equal(BACKFILL_ESTIMATE_KEYED_BATCH_SIZE, 100);
    assert.deepEqual(sizes, [100, 100, 50]);
    assert.deepEqual(result.perEpisode.map((ep) => ep.episodeKey), episodes.map((ep) => ep.episodeKey));
    assert.equal(result.cachedCount, 3);
    assert.equal(result.totalEstimatedMicros, 3 * CACHED_MICROS + 247 * FRESH_MICROS);
  });

  it('splits 25 episodes without a key into batches of 10, 10 and 5 and sums them', async () => {
    const sizes: number[] = [];
    const episodes = episodesOf(25);
    const result = await estimateBackfillApi({ episodes, creditKey: null, fetchImpl: quoteServer(sizes, false) });
    assert.equal(BACKFILL_ESTIMATE_ANONYMOUS_BATCH_SIZE, 10);
    assert.deepEqual(sizes, [10, 10, 5]);
    assert.deepEqual(result.perEpisode.map((ep) => ep.episodeKey), episodes.map((ep) => ep.episodeKey));
    assert.equal(result.cachedCount, 3);
    assert.equal(result.freshCount, 22);
    const total = 3 * CACHED_MICROS + 22 * FRESH_MICROS;
    assert.equal(result.totalEstimatedMicros, total);
    assert.equal(result.totalEstimatedUsd, total / MICROS_PER_USD);
    assert.equal(result.source, 'server');
  });

  it('asks this and every later batch in 10s once the server refuses 100 for a dropped wallet', async () => {
    const sizes: number[] = [];
    const episodes = episodesOf(255);
    const result = await estimateBackfillApi({ episodes, creditKey: SAMPLE_CREDIT_KEY, fetchImpl: quoteServer(sizes, false) });
    // One refused 100, then 10s: 27 requests, under the 60 a minute, never another refused 100.
    assert.deepEqual(sizes, [100, ...Array(25).fill(10), 5]);
    assert.deepEqual(result.perEpisode.map((ep) => ep.episodeKey), episodes.map((ep) => ep.episodeKey));
    assert.equal(result.cachedCount, 26);
    assert.equal(result.totalEstimatedMicros, 26 * CACHED_MICROS + 229 * FRESH_MICROS);
  });

  it('sends nothing for no episodes', async () => {
    const sizes: number[] = [];
    const result = await estimateBackfillApi({ episodes: [], fetchImpl: quoteServer(sizes, false) });
    assert.deepEqual(sizes, []);
    assert.equal(result.totalEstimatedMicros, 0);
    assert.deepEqual(result.perEpisode, []);
  });

  it('fails the quote when a batch fails, so the app shows its own estimate', async () => {
    let calls = 0;
    const fetchImpl = makeMockFetch(() => {
      calls += 1;
      return calls === 2
        ? { status: 503, body: { error: 'UNAVAILABLE' } }
        : { status: 200, body: { totalEstimatedMicros: 0, perEpisode: [] } };
    });
    await assert.rejects(estimateBackfillApi({ episodes: episodesOf(15), fetchImpl }), NotesApiError);
    // A refused batch no larger than the anonymous cap is not asked again.
    let refused = 0;
    const refusing = makeMockFetch(() => {
      refused += 1;
      return { status: 400, body: { error: 'INVALID_EPISODE_KEY' } };
    });
    await assert.rejects(estimateBackfillApi({ episodes: episodesOf(5), creditKey: SAMPLE_CREDIT_KEY, fetchImpl: refusing }), NotesApiError);
    assert.equal(refused, 1);
  });
});

describe('Retry and backfill send the current audio link', () => {
  const EXPIRED = 'https://private.example.com/audio.mp3?ep=1&sig=old';
  const FRESH = 'https://private.example.com/audio.mp3?ep=1&sig=new';
  const MOVED = 'https://cdn2.example.com/audio.mp3?ep=1&sig=new';
  const TOKEN_FEED = 'https://members.example.com/feed.xml?token=t';
  const failedNote = (overrides: Partial<EpisodeNote> = {}) =>
    makeSampleNote({ status: 'failed', feedUrl: TOKEN_FEED, episodeId: 'ep-1', episodeGuid: 'guid-1', mediaUrl: EXPIRED, ...overrides });
  const libraryEp = (overrides: Partial<LibraryEpisodeLink> = {}): LibraryEpisodeLink => ({
    id: 'ep-1',
    podcastId: 'local_pod_1',
    guid: 'guid-1',
    mediaUrl: FRESH,
    ...overrides,
  });
  /** The note's own subscription in the library: the show at its feed address. */
  const ownShow = { id: 'local_pod_1', feedUrl: TOKEN_FEED, isImportedMedia: false, settings: {} };
  /** The note as its capture sends it: with the private source it records. */
  const sourced = (note: EpisodeNote) => withPrivateSource(note, {});
  /** The keys a note is reached by: its own and the one `/queue` sends. */
  const keysOf = (note: EpisodeNote) => [captureEpisodeKey(note), queueNoteKeys(note, {}).serverEpisodeKey];

  it("takes only a web link, else keeps the note's own", () => {
    const note = sourced(failedNote());
    assert.equal(refreshedNoteMediaUrl(note, ` ${FRESH} `, {}), FRESH);
    for (const notWeb of [undefined, '', '  ', 'file:///local.mp3']) {
      assert.equal(refreshedNoteMediaUrl(note, notWeb, {}), EXPIRED, String(notWeb));
    }
  });

  it('takes a new token in the query, which keeps both keys, for public and private notes', () => {
    const cases = [
      makeSampleNote({ status: 'failed', mediaUrl: 'https://cdn.example.com/a.mp3?sig=old' }),
      sourced(failedNote()),
      // Without a feed the source is the audio link: the one recorded stays its source.
      sourced(failedNote({ feedUrl: '' })),
    ];
    for (const note of cases) {
      const fresh = note.mediaUrl.replace('sig=old', 'sig=new');
      assert.equal(refreshedNoteMediaUrl(note, fresh, {}), fresh, note.feedUrl);
      assert.deepEqual(keysOf({ ...note, mediaUrl: fresh }), keysOf(note), note.feedUrl);
    }
  });

  it("keeps the note's own link when the new one would change either key", () => {
    // A private note: its private key hashes the audio path.
    assert.equal(refreshedNoteMediaUrl(sourced(failedNote()), MOVED, {}), EXPIRED);
    // A note keyed by its audio (a public feed without a guid): its own key is the audio path.
    const audioKeyed = makeSampleNote({ status: 'failed', episodeGuid: '', mediaUrl: EXPIRED });
    assert.equal(audioKeyed.episodeKey, computeEpisodeKey({ mediaUrl: EXPIRED }));
    assert.equal(refreshedNoteMediaUrl(audioKeyed, MOVED, {}), EXPIRED);
    // A feedless private note that recorded no source: its full link is its source.
    assert.equal(refreshedNoteMediaUrl(failedNote({ feedUrl: '' }), FRESH, {}), EXPIRED);
  });

  it('takes a new path for a public note keyed by its feed and guid, never under a saved login', () => {
    const note = makeSampleNote({ status: 'failed' });
    const moved = 'https://cdn2.example.com/audio/ep-2025-knives.mp3';
    assert.equal(refreshedNoteMediaUrl(note, moved, {}), moved);
    assert.equal(queueNoteKeys({ ...note, mediaUrl: moved }, {}).serverEpisodeKey, note.episodeKey);
    assert.equal(refreshedNoteMediaUrl(note, moved, { username: 'listener' }), note.mediaUrl);
  });

  it('keeps the link of a private note on a new path from Retry and a capture, queued or never queued', () => {
    // A note without a job may still have one on the server (a lost `/queue` response), so a
    // new server key could charge twice: the note keeps its old link until it is captured anew.
    for (const note of [sourced(failedNote()), sourced(failedNote({ status: 'pending_backfill' }))]) {
      assert.equal(captureInputForStoredNote(note, ownShow, libraryEp({ mediaUrl: MOVED })).mediaUrl, EXPIRED, note.status);
      assert.equal(recapturedNote(note, { feedUrl: TOKEN_FEED, mediaUrl: MOVED }).mediaUrl, EXPIRED, note.status);
      assert.equal(recapturedNote(note, { feedUrl: TOKEN_FEED, mediaUrl: FRESH }).mediaUrl, FRESH, 'a new token keeps both keys');
    }
  });

  it("takes the library episode's current link and ID only when the episode is surely the note's", () => {
    const note = failedNote();
    const sameId = libraryEp({ guid: 'guid-changed' });
    const sameGuid = libraryEp({ id: 'ep-9' });
    const guidless = libraryEp({ id: 'guid-1', guid: '' });
    for (const episode of [sameId, sameGuid, guidless]) {
      const input = captureInputForStoredNote(note, ownShow, episode);
      assert.equal(input.mediaUrl, FRESH, episode.id);
      assert.equal(input.episodeId, episode.id, episode.id);
      // Without its show there is no subscription to compare: the ID alone ties nothing.
      assert.equal(captureInputForStoredNote(note, undefined, episode).mediaUrl, EXPIRED, episode.id);
    }
    // Another episode of the feed shares the address without its query.
    const another = libraryEp({ id: 'ep-2', guid: 'guid-2', mediaUrl: FRESH.replace('ep=1', 'ep=2') });
    assert.equal(captureInputForStoredNote(note, ownShow, another).mediaUrl, EXPIRED);
    assert.equal(captureInputForStoredNote(note, ownShow, another).episodeId, 'ep-1');
    assert.equal(captureInputForStoredNote(note, ownShow, undefined).mediaUrl, EXPIRED);
    const downloaded = { ...sameId, mediaUrl: 'file:///downloads/ep-1.mp3' };
    assert.equal(captureInputForStoredNote(note, ownShow, downloaded).mediaUrl, EXPIRED);
  });

  it('carries the library episode ID to a note that lacks one or holds a stale one', () => {
    for (const episodeId of [undefined, 'stale-id']) {
      const input = captureInputForStoredNote(failedNote({ episodeId }), ownShow, libraryEp({ id: 'ep-new' }));
      assert.equal(input.episodeId, 'ep-new', String(episodeId));
    }
  });

  it("takes an episode of another library show only at the note's own feed address", () => {
    const note = failedNote();
    const elsewhere = libraryEp({ podcastId: 'pod-2' });
    assert.equal(captureInputForStoredNote(note, undefined, elsewhere).mediaUrl, EXPIRED, 'no show ties it');
    // The note's feed subscribed again as a new show (http or https alike): the same subscription.
    const again = { id: 'pod-2', feedUrl: TOKEN_FEED.replace('https:', 'http:'), isImportedMedia: false, settings: {} };
    assert.equal(captureInputForStoredNote(note, again, elsewhere).mediaUrl, FRESH);
    assert.equal(captureInputForStoredNote(note, { ...again, id: 'pod-3' }, elsewhere).mediaUrl, EXPIRED, "not the episode's show");
    const otherToken = { ...again, feedUrl: TOKEN_FEED.replace('token=t', 'token=u') };
    assert.equal(captureInputForStoredNote(note, otherToken, elsewhere).mediaUrl, EXPIRED, 'another subscription');
  });

  it("never sends a private feed's link under the public key of the same show's note", () => {
    // The listener replaced the public subscription with the show's token feed: the same guids.
    const publicNote = makeSampleNote({ status: 'failed', episodeGuid: 'guid-1', mediaUrl: 'https://cdn.example.com/public/ep1.mp3' });
    const tokenShow = { id: 'pod-private', feedUrl: `${SAMPLE_FEED_URL}?token=secret`, isImportedMedia: false, settings: {} };
    const tokenEp = libraryEp({ id: 'ep-private', podcastId: 'pod-private', mediaUrl: 'https://cdn.example.com/public/ep1.mp3?sig=s' });
    const input = captureInputForStoredNote(publicNote, tokenShow, tokenEp);
    assert.equal(input.mediaUrl, publicNote.mediaUrl);
    assert.equal(input.episodeId, publicNote.episodeId);
    const keys = queueNoteKeys(input, input);
    assert.equal(keys.publicFeedUrl, SAMPLE_FEED_URL, 'still sent as the public feed');
    assert.equal(buildQueueNotePayload(input, keys).mediaUrl, publicNote.mediaUrl);
  });

  it('quotes the backfill under the key its capture sends with the current link', () => {
    const note = failedNote({ status: 'pending_backfill' });
    const input = captureInputForStoredNote(note, ownShow, libraryEp());
    assert.equal(input.mediaUrl, FRESH);
    const sent = queueNoteKeys(input, input);
    assert.equal(backfillEstimateInput(note, ownShow, libraryEp()).episodeKey, sent.serverEpisodeKey);
    assert.equal(buildQueueNotePayload(input, sent).mediaUrl, FRESH);
    // The private key drops the query and the source is the feed: one key with either link.
    assert.equal(sent.serverEpisodeKey, backfillEstimateInput(note, undefined).episodeKey);
  });
});

describe("Only a note's own subscription lends it a login and episodes", () => {
  const PUBLIC_LINK = 'https://cdn.example.com/public/ep1.mp3';
  const publicNote = () => makeSampleNote({ status: 'failed', episodeId: 'ep-1', episodeGuid: 'guid-1', mediaUrl: PUBLIC_LINK });
  const showAt = (id: string, feedUrl: string, overrides: { username?: string; isImportedMedia?: boolean } = {}) => ({
    id,
    feedUrl,
    isImportedMedia: overrides.isImportedMedia ?? false,
    settings: { username: overrides.username, hasPassword: Boolean(overrides.username) },
  });

  it("never re-keys or blocks a public note by another show's login or imported-media flag", () => {
    const note = publicNote();
    const strangers = [
      // Matched by the note's audio link: an imported copy, or a show re-hosting the file.
      showAt('pod-audio', 'https://other.example.com/feed.xml', { username: 'someone', isImportedMedia: true }),
      // Matched by the note's feed address without the query: a member feed of the same show.
      showAt('pod-token', `${SAMPLE_FEED_URL}?token=x`, { username: 'member' }),
    ];
    for (const show of strangers) {
      const input = captureInputForStoredNote(note, show);
      assert.equal(input.username, undefined, show.id);
      assert.equal(input.hasPassword, undefined, show.id);
      assert.equal(input.isImportedMedia, undefined, show.id);
      assert.equal(input.privateSourceHash, undefined, show.id);
      assert.equal(getNotesCaptureBlock(input, { skipPrivateFeeds: true }), null, show.id);
      assert.equal(queueNoteKeys(input, input).serverEpisodeKey, note.episodeKey, show.id);
      assert.equal(backfillEstimateInput(note, show).episodeKey, note.episodeKey, show.id);
    }
    // Its own show (http or https alike) still lends its saved login.
    const own = showAt('local_pod_1', SAMPLE_FEED_URL.replace('https:', 'http:'), { username: 'listener' });
    assert.equal(captureInputForStoredNote(note, own).username, 'listener');
  });

  it('takes no link from a show that moved in place, though it keeps its show and episode IDs', () => {
    const note = publicNote();
    const signed = 'https://cdn.example.com/members/ep1.mp3?sig=s';
    for (const feedUrl of [`${SAMPLE_FEED_URL}?token=SECRET`, 'https://newhost.example.com/feed.xml']) {
      const moved = showAt('local_pod_1', feedUrl);
      const episode = { id: 'ep-1', podcastId: 'local_pod_1', guid: 'guid-1', mediaUrl: signed };
      const input = captureInputForStoredNote(note, moved, episode);
      assert.equal(input.mediaUrl, PUBLIC_LINK, feedUrl);
      const keys = queueNoteKeys(input, input);
      assert.equal(keys.publicFeedUrl, SAMPLE_FEED_URL, feedUrl);
      assert.equal(buildQueueNotePayload(input, keys).mediaUrl, PUBLIC_LINK, feedUrl);
    }
  });
});

describe('A capture of a stored note keeps it by one rule (recapturedNote)', () => {
  const PUBLIC_LINK = 'https://cdn.example.com/public/ep1.mp3';
  const MEMBER_FEED = `${SAMPLE_FEED_URL}?token=member`;
  const MEMBER_LINK = 'https://cdn.example.com/members/ep1.mp3?sig=m';
  const noteAt = (overrides: Partial<EpisodeNote> = {}) =>
    makeSampleNote({ status: 'failed', episodeGuid: 'guid-1', mediaUrl: PUBLIC_LINK, ...overrides });
  /** The listener's member feed at the public feed's address: the same key on this device. */
  const memberCapture = { feedUrl: MEMBER_FEED, episodeGuid: 'guid-1', mediaUrl: MEMBER_LINK };
  const publicCapture = { feedUrl: SAMPLE_FEED_URL, episodeGuid: 'guid-1', mediaUrl: PUBLIC_LINK };

  it("turns a public note private with the capture's feed, audio link and source together", () => {
    const note = noteAt();
    assert.equal(captureEpisodeKey(memberCapture), note.episodeKey, 'the capture finds the note');
    const turned = recapturedNote(note, memberCapture);
    assert.equal(turned.isPrivateFeed, true);
    assert.equal(turned.feedUrl, MEMBER_FEED);
    assert.equal(turned.mediaUrl, MEMBER_LINK);
    assert.equal(turned.privateSourceHash, computePrivateSourceHash(MEMBER_FEED));
    assert.equal(captureEpisodeKey(turned), note.episodeKey, 'its own key stays');
    const keys = queueNoteKeys(turned, {});
    assert.equal(keys.publicFeedUrl, undefined);
    assert.equal(buildQueueNotePayload(turned, keys).mediaUrl, MEMBER_LINK);
    // A login its own show gained turns it private too, at its own address.
    const login = { ...publicCapture, mediaUrl: MEMBER_LINK, username: 'Listener', hasPassword: true };
    const loggedIn = recapturedNote(note, login);
    assert.equal(loggedIn.mediaUrl, MEMBER_LINK);
    assert.equal(loggedIn.privateSourceHash, computePrivateSourceHash(privateSourceUrl(SAMPLE_FEED_URL, MEMBER_LINK, 'listener')));
  });

  it('is refreshed on Retry from the member feed subscribed again, once it took that feed', () => {
    const turned = recapturedNote(noteAt(), memberCapture);
    const member = { id: 'pod-member', feedUrl: MEMBER_FEED, isImportedMedia: false, settings: {} };
    const fresh = MEMBER_LINK.replace('sig=m', 'sig=n');
    const episode = { id: 'ep-member', podcastId: 'pod-member', guid: 'guid-1', mediaUrl: fresh };
    assert.equal(captureInputForStoredNote(turned, member, episode).mediaUrl, fresh);
  });

  it('takes the current link on Retry of a public note whose own show gained a login', () => {
    const note = noteAt({ episodeId: 'ep-1' });
    const loginShow = { id: 'local_pod_1', feedUrl: SAMPLE_FEED_URL, isImportedMedia: false, settings: { username: 'listener', hasPassword: true } };
    const episode = { id: 'ep-1', podcastId: 'local_pod_1', guid: 'guid-1', mediaUrl: MEMBER_LINK };
    const input = captureInputForStoredNote(note, loginShow, episode);
    assert.equal(input.mediaUrl, MEMBER_LINK);
    assert.equal(recapturedNote(note, input).mediaUrl, MEMBER_LINK, 'and the capture keeps it');
    assert.equal(queueNoteKeys(input, input).publicFeedUrl, undefined);
  });

  it('keeps a note once private on its own feed and source when a public capture reaches it', () => {
    // A token-feed note made before the record: private by its own address alone.
    const older = noteAt({ feedUrl: MEMBER_FEED, mediaUrl: MEMBER_LINK });
    assert.equal(older.isPrivateFeed, undefined);
    const kept = recapturedNote(older, publicCapture);
    assert.equal(kept.isPrivateFeed, true, 'never marked public again');
    assert.equal(kept.feedUrl, MEMBER_FEED);
    assert.equal(kept.privateSourceHash, computePrivateSourceHash(MEMBER_FEED), 'never the public address');
    assert.equal(kept.mediaUrl, MEMBER_LINK, 'a new path would change its private key');
  });

  it("records a private capture's feed as the first source of a private note, and never another", () => {
    const recorded = noteAt({ isPrivateFeed: true });
    const sourced = recapturedNote(recorded, memberCapture);
    assert.equal(sourced.privateSourceHash, computePrivateSourceHash(MEMBER_FEED));
    assert.equal(sourced.feedUrl, SAMPLE_FEED_URL, 'its own feed stays');
    assert.equal(sourced.mediaUrl, PUBLIC_LINK, 'a new path would change its private key');
    const again = recapturedNote(sourced, { ...memberCapture, feedUrl: `${SAMPLE_FEED_URL}?token=other` });
    assert.equal(again.privateSourceHash, sourced.privateSourceHash);
    // The source of a public capture is the note's own feed.
    const fromPublic = recapturedNote(noteAt({ feedUrl: MEMBER_FEED, isPrivateFeed: true }), publicCapture);
    assert.equal(fromPublic.privateSourceHash, computePrivateSourceHash(MEMBER_FEED));
  });

  it("takes the capture's IDs, artwork and transcript link only on the note's own subscription", () => {
    const own = {
      episodeId: 'ep-member',
      podcastId: 'pod-member',
      artworkUrl: 'https://img.example.com/member.jpg',
      transcriptUrl: 'https://cdn.example.com/member.vtt',
    };
    const memberNote = noteAt({ feedUrl: MEMBER_FEED, mediaUrl: MEMBER_LINK, isPrivateFeed: true, ...own });
    // The same show's public subscription, at the note's address without the query.
    const fromPublicShow = {
      ...publicCapture,
      episodeId: 'ep-public',
      podcastId: 'pod-public',
      artworkUrl: 'https://img.example.com/public.jpg',
      transcriptUrl: 'https://cdn.example.com/public.vtt',
    };
    const kept = recapturedNote(memberNote, fromPublicShow);
    for (const field of ['episodeId', 'podcastId', 'artworkUrl', 'transcriptUrl'] as const) {
      assert.equal(kept[field], own[field], field);
    }
    // Its own subscription, spelled another way, gives its current details.
    const respelled = { ...memberCapture, feedUrl: MEMBER_FEED.replace('https:', 'http:'), episodeId: 'ep-member-2', podcastId: 'pod-member-2' };
    assert.equal(recapturedNote(memberNote, respelled).episodeId, 'ep-member-2');
    assert.equal(recapturedNote(memberNote, respelled).podcastId, 'pod-member-2');
    assert.equal(recapturedNote(memberNote, memberCapture).episodeId, 'ep-member', 'a capture without an ID keeps the own');
    // A public note a member capture turns private moves to that subscription, details and all.
    const turned = recapturedNote(noteAt({ episodeId: 'ep-public', podcastId: 'pod-public' }), {
      ...memberCapture,
      episodeId: 'ep-member',
      podcastId: 'pod-member',
    });
    assert.equal(turned.episodeId, 'ep-member');
    assert.equal(turned.podcastId, 'pod-member');
  });

  it('keeps a public note public under a public capture, and takes a link that keeps both keys', () => {
    const note = noteAt();
    const moved = 'https://cdn2.example.com/public/ep1.mp3';
    const kept = recapturedNote(note, { ...publicCapture, mediaUrl: moved });
    assert.equal(kept.isPrivateFeed, false);
    assert.equal(kept.privateSourceHash, undefined);
    assert.equal(kept.feedUrl, SAMPLE_FEED_URL);
    assert.equal(kept.mediaUrl, moved);
  });

  it("never takes another subscription's link that differs only in its query", () => {
    // Both keys drop the audio link's query, so they cannot tell a member's signed link from
    // the public (or teaser) one, nor two members' tokens: only the subscription can.
    const signed = 'https://cdn.example.com/members/ep1.mp3?token=member';
    const memberNote = noteAt({ feedUrl: MEMBER_FEED, mediaUrl: signed, isPrivateFeed: true });
    const sourced = withPrivateSource(memberNote, {});
    for (const link of ['https://cdn.example.com/members/ep1.mp3', 'https://cdn.example.com/members/ep1.mp3?teaser=1']) {
      const fromPublic = { ...publicCapture, mediaUrl: link };
      assert.equal(queueNoteKeys({ ...sourced, mediaUrl: link }, {}).serverEpisodeKey, queueNoteKeys(sourced, {}).serverEpisodeKey);
      const kept = recapturedNote(memberNote, fromPublic);
      assert.equal(kept.mediaUrl, signed, link);
      assert.equal(fallbackNoteMediaUrl(kept, fromPublic), undefined, link);
    }
    // Two member subscriptions of the same show: tokens a and b.
    const noteA = noteAt({ feedUrl: `${SAMPLE_FEED_URL}?token=a`, mediaUrl: `${PUBLIC_LINK}?token=a`, isPrivateFeed: true });
    const fromB = { feedUrl: `${SAMPLE_FEED_URL}?token=b`, episodeGuid: 'guid-1', mediaUrl: `${PUBLIC_LINK}?token=b` };
    const keptA = recapturedNote(noteA, fromB);
    assert.equal(keptA.mediaUrl, noteA.mediaUrl);
    assert.equal(fallbackNoteMediaUrl(keptA, fromB), undefined);
  });

  it('takes a new query token from its own subscription, however its address is spelled', () => {
    const memberNote = noteAt({ feedUrl: MEMBER_FEED, mediaUrl: MEMBER_LINK, isPrivateFeed: true });
    const fresh = MEMBER_LINK.replace('sig=m', 'sig=n');
    assert.equal(recapturedNote(memberNote, { ...memberCapture, mediaUrl: fresh }).mediaUrl, fresh);
    const respelled = { ...memberCapture, feedUrl: MEMBER_FEED.replace('https:', 'http:'), mediaUrl: fresh };
    assert.equal(recapturedNote(memberNote, respelled).mediaUrl, fresh);
  });
});

describe('A failed note keyed by its audio link tells the listener to capture it again', () => {
  const AUDIO_LINK = 'https://cdn.example.com/members/ep1.mp3?sig=m';
  const failedAt = (overrides: Partial<EpisodeNote>) =>
    makeSampleNote({ status: 'failed', mediaUrl: AUDIO_LINK, ...overrides });

  it('hints when the note has no GUID or no feed', () => {
    const noGuid = failedAt({ episodeGuid: '' });
    assert.equal(failedNoteRecaptureHint(noGuid), FAILED_NOTE_RECAPTURE_HINT);
    assert.equal(failedNoteRecaptureHint(failedAt({ feedUrl: '' })), FAILED_NOTE_RECAPTURE_HINT);
    // Why: a new path is another note, so Retry never takes it.
    const moved = refreshedNoteMediaUrl(noGuid, 'https://cdn.example.com/members/v2/ep1.mp3', {});
    assert.equal(moved, AUDIO_LINK);
    // A new signed query keeps the note's key, so Retry can take it: the hint never says otherwise.
    const resigned = refreshedNoteMediaUrl(noGuid, AUDIO_LINK.replace('sig=m', 'sig=n'), {});
    assert.notEqual(resigned, AUDIO_LINK);
  });

  it('sends the listener to Retry first, then to delete and capture again', () => {
    assert.match(FAILED_NOTE_RECAPTURE_HINT, /^If Retry keeps failing, /);
    assert.ok(
      FAILED_NOTE_RECAPTURE_HINT.indexOf('Retry') < FAILED_NOTE_RECAPTURE_HINT.indexOf('Delete'),
      'Retry can still adopt a running job; deleting first could charge twice'
    );
    assert.doesNotMatch(FAILED_NOTE_RECAPTURE_HINT, /keeps using the old/);
  });

  it('gives no hint to a note keyed by its feed and GUID, or to a restored copy', () => {
    assert.equal(failedNoteRecaptureHint(failedAt({ episodeGuid: 'guid-1' })), undefined);
    const restored = failedAt({ feedUrl: '', episodeGuid: restoredEpisodeGuid('a'.repeat(64)) });
    assert.equal(failedNoteRecaptureHint(restored), undefined);
  });

  it('gives no hint to a note that has not failed, or whose audio is a file on this device', () => {
    assert.equal(failedNoteRecaptureHint({ ...failedAt({ episodeGuid: '' }), status: 'queued' }), undefined);
    const local = failedAt({ episodeGuid: '', mediaUrl: 'file:///var/mobile/ep1.mp3' });
    assert.equal(failedNoteRecaptureHint(local), undefined);
  });
});

describe("Retry finds a note's own subscription, which the same show's other one may shadow", () => {
  const MEMBER_FEED = `${SAMPLE_FEED_URL}?token=member`;
  const publicShow = { id: 'pod-public', feedUrl: SAMPLE_FEED_URL, isImportedMedia: false, settings: {} };
  const memberShow = {
    id: 'pod-member',
    feedUrl: MEMBER_FEED,
    isImportedMedia: false,
    settings: { username: 'listener', hasPassword: true },
  };
  const publicEp = { id: 'ep-public', podcastId: 'pod-public', guid: 'guid-1', mediaUrl: 'https://cdn.example.com/public/ep1.mp3' };
  const memberEp = { id: 'ep-member', podcastId: 'pod-member', guid: 'guid-1', mediaUrl: 'https://cdn.example.com/members/ep1.mp3?sig=new' };
  const memberNote = (episodeId: string) =>
    makeSampleNote({
      status: 'failed',
      feedUrl: MEMBER_FEED,
      episodeId,
      episodeGuid: 'guid-1',
      mediaUrl: 'https://cdn.example.com/members/ep1.mp3?sig=old',
      isPrivateFeed: true,
    });
  // The public show comes first in the library, as `match` ranks shows and episodes.
  const resolve = libraryNoteResolver([publicEp, memberEp], [publicShow, memberShow]);

  it('finds the member show and its episode, by ID else guid, where the generic match finds the public one', () => {
    for (const episodeId of ['ep-public', 'gone', 'ep-member']) {
      assert.deepEqual(resolve.ownSubscription(memberNote(episodeId)), { episode: memberEp, podcast: memberShow }, episodeId);
    }
    assert.equal(resolve.match(memberNote('ep-public')).podcast, publicShow, "an ID stamped from the public show's episode");
    assert.equal(resolve.match(memberNote('gone')).podcast, publicShow, 'the first show at the address');
    const note = memberNote('ep-public');
    const { episode, podcast } = resolve.ownSubscription(note);
    const input = captureInputForStoredNote(note, podcast, episode);
    assert.equal(input.username, 'listener');
    assert.equal(input.mediaUrl, memberEp.mediaUrl);
    assert.equal(input.episodeId, 'ep-member');
  });

  it("finds a public note's own show, and nothing once its own subscription is gone", () => {
    const publicNote = makeSampleNote({ status: 'failed', episodeId: 'ep-member', episodeGuid: 'guid-1' });
    assert.deepEqual(resolve.ownSubscription(publicNote), { episode: publicEp, podcast: publicShow });
    assert.deepEqual(libraryNoteResolver([publicEp], [publicShow]).ownSubscription(memberNote('ep-member')), {});
    const respelled = { ...memberShow, feedUrl: 'http://feeds.example.com:80/culinary-craft.xml/?token=member' };
    assert.equal(libraryNoteResolver([memberEp], [respelled]).ownSubscription(memberNote('gone')).episode, memberEp);
  });
});

describe('One feed subscription however its address is spelled', () => {
  const FEED = 'https://m.example.com/feed?token=t';

  it('is the same with a trailing slash, a default port, http or https, the host case or a fragment', () => {
    const spellings = [
      'https://m.example.com/feed/?token=t',
      'https://m.example.com:443/feed?token=t',
      'http://m.example.com:80/feed?token=t',
      'http://M.Example.com/feed?token=t#latest',
      ' https://m.example.com/feed//?token=t ',
    ];
    for (const same of spellings) assert.ok(isSameFeedSubscription(FEED, same), same);
    assert.ok(isSameFeedSubscription('https://m.example.com/', 'https://m.example.com'));
  });

  it('is another with another token, login, path case or port', () => {
    const others = [
      'https://m.example.com/feed?token=u',
      'https://m.example.com/feed',
      'https://dan@m.example.com/feed?token=t',
      'https://m.example.com/Feed?token=t',
      'https://m.example.com:8443/feed?token=t',
      'http://m.example.com:443/feed?token=t',
    ];
    for (const other of others) assert.equal(isSameFeedSubscription(FEED, other), false, other);
    assert.equal(isSameFeedSubscription('', ''), false, 'no feed is no subscription');
    assert.equal(isSameFeedSubscription(undefined, FEED), false);
  });

  it('lets Retry keep the login and refresh the link after a slash-only feed move', () => {
    const note = makeSampleNote({
      status: 'failed',
      feedUrl: 'https://m.example.com/feed',
      episodeId: 'ep-1',
      episodeGuid: 'g1',
      mediaUrl: 'https://cdn.example.com/a.mp3?sig=old',
      isPrivateFeed: true,
    });
    const moved = { id: 'pod-1', feedUrl: 'https://m.example.com/feed/', isImportedMedia: false, settings: { username: 'listener', hasPassword: true } };
    const fresh = 'https://cdn.example.com/a.mp3?sig=new';
    const input = captureInputForStoredNote(note, moved, { id: 'ep-1', podcastId: 'pod-1', guid: 'g1', mediaUrl: fresh });
    assert.equal(input.username, 'listener');
    assert.equal(input.mediaUrl, fresh);
  });

  it('never changes a recorded source hash, which reads the address as given', () => {
    assert.notEqual(computePrivateSourceHash('https://m.example.com/feed/'), computePrivateSourceHash('https://m.example.com/feed'));
  });
});

describe('A capture opens a note whose job still runs as it is', () => {
  it('opens a ready note, or a queued or processing one with a job, as it is', () => {
    assert.equal(opensNoteAsIs({ status: 'ready' }), true);
    for (const status of ['queued', 'processing'] as const) {
      assert.equal(hasJobInFlight({ status, jobId: 'job-1' }), true, status);
      assert.equal(opensNoteAsIs({ status, jobId: 'job-1' }), true, status);
      // Without a job no poll settles it, so a capture sends it again.
      assert.equal(opensNoteAsIs({ status }), false, `${status} without a job`);
    }
    for (const status of ['failed', 'pending_backfill'] as const) {
      assert.equal(opensNoteAsIs({ status, jobId: 'job-1' }), false, status);
    }
  });

  it('so a public note whose job runs is never turned private and sent again', () => {
    const running = makeSampleNote({ status: 'processing', jobId: 'job-1', episodeGuid: 'guid-1' });
    const memberCapture = { feedUrl: `${SAMPLE_FEED_URL}?token=member`, episodeGuid: 'guid-1', mediaUrl: 'https://cdn.example.com/m.mp3' };
    assert.equal(captureEpisodeKey(memberCapture), running.episodeKey, 'the capture finds it');
    assert.equal(opensNoteAsIs(running), true);
    assert.equal(recapturedNote(running, memberCapture).isPrivateFeed, true, 'which a capture would do');
  });
});

describe('A note keeps the private source it was first sent with', () => {
  const LOGIN_FEED = 'https://feeds.example.com/members.xml';
  const firstLogin = { username: 'Listener', hasPassword: true };
  const loginShow = (username: string) => ({
    id: 'local_pod_1',
    feedUrl: LOGIN_FEED,
    isImportedMedia: false,
    settings: { username, hasPassword: true },
  });
  const firstCapture = () =>
    withPrivateSource(makeSampleNote({ status: 'pending_backfill', feedUrl: LOGIN_FEED, isPrivateFeed: true }), firstLogin);

  it('records the source of its first private capture, and never another', () => {
    const recorded = firstCapture();
    const source = privateSourceUrl(LOGIN_FEED, recorded.mediaUrl, 'listener');
    assert.equal(recorded.privateSourceHash, computePrivateSourceHash(source));
    assert.equal(withPrivateSource(recorded, { username: 'someone' }).privateSourceHash, recorded.privateSourceHash);
    const publicNote = makeSampleNote();
    assert.equal(withPrivateSource(publicNote, {}), publicNote, 'a public note records none');
  });

  it('is sent under its first key after the show is removed or its login is edited', () => {
    const recorded = firstCapture();
    const first = queueNoteKeys({ ...recorded, privateSourceHash: undefined }, firstLogin);
    assert.deepEqual(queueNoteKeys(recorded, firstLogin), first, 'recording changes nothing');
    for (const show of [undefined, loginShow(''), loginShow('someone')]) {
      const label = show ? `login "${show.settings.username}"` : 'show removed';
      const input = captureInputForStoredNote(recorded, show);
      assert.deepEqual(queueNoteKeys(input, input), first, label);
      assert.equal(backfillEstimateInput(recorded, show).episodeKey, first.serverEpisodeKey, label);
    }
    // Without the record the source follows today's login: a new key, a new full-price job.
    const unrecorded = captureInputForStoredNote({ ...recorded, privateSourceHash: undefined }, loginShow('someone'));
    assert.notEqual(queueNoteKeys(unrecorded, unrecorded).serverEpisodeKey, first.serverEpisodeKey);
  });

  it('is carried by a Retry input, so a note made before the record gets the source it is sent with', () => {
    const older = makeSampleNote({ status: 'failed', feedUrl: LOGIN_FEED });
    const input = captureInputForStoredNote(older, loginShow('Listener'));
    assert.equal(input.privateSourceHash, firstCapture().privateSourceHash);
    assert.equal(captureInputForStoredNote(makeSampleNote({ status: 'failed' }), undefined).privateSourceHash, undefined);
  });
});

describe('Stored notes are matched to the library by one index per run', () => {
  const FEED = 'https://feeds.example.com/show.xml';
  const show = { id: 'pod-1', feedUrl: FEED };
  const otherShow = { id: 'pod-2', feedUrl: 'https://feeds.example.com/other.xml' };
  const ep = (id: string, overrides: Partial<LibraryEpisodeLink> = {}): LibraryEpisodeLink => ({
    id,
    podcastId: 'pod-1',
    guid: `guid-${id}`,
    mediaUrl: `https://cdn.example.com/${id}.mp3`,
    ...overrides,
  });
  const noteFor = (overrides: Partial<EpisodeNote>) =>
    makeSampleNote({ feedUrl: FEED, episodeId: 'gone', episodeGuid: 'guid-none', mediaUrl: 'https://cdn.example.com/none.mp3', ...overrides });

  it('finds the episode by its ID first, with its show', () => {
    const a = ep('a', { podcastId: 'pod-2' });
    assert.deepEqual(libraryNoteResolver([ep('b'), a], [show, otherShow]).match(noteFor({ episodeId: 'a' })), { episode: a, podcast: otherShow });
  });

  it('else takes the first library episode that is its restored copy, has its feed and guid, or its audio', () => {
    const note = noteFor({ episodeGuid: 'guid-target', mediaUrl: 'https://cdn.example.com/target.mp3?sig=1' });
    const byAudio = ep('m', { podcastId: 'pod-2', mediaUrl: 'https://CDN.example.com/target.mp3?sig=2' });
    const byFeedGuid = ep('f', { guid: 'guid-target' });
    const restored = ep('r', { podcastId: 'pod-gone', guid: restoredEpisodeGuid(note.episodeKey) });
    for (const library of [[byAudio, byFeedGuid, restored], [byFeedGuid, restored, byAudio], [restored, byAudio, byFeedGuid]]) {
      const found = libraryNoteResolver(library, [show, otherShow]).match(note);
      assert.equal(found.episode, library[0], library[0].id);
      assert.equal(found.podcast, [show, otherShow].find((it) => it.id === library[0].podcastId), library[0].id);
    }
  });

  it("matches a guid exactly, and only under a show at the note's feed, else gives that show alone", () => {
    const note = noteFor({ episodeGuid: 'g1' });
    const otherFeed = ep('o', { podcastId: 'pod-2', guid: 'g1' });
    const orphan = ep('p', { podcastId: 'pod-gone', guid: 'g1' });
    const padded = ep('q', { guid: ' g1 ' });
    assert.deepEqual(libraryNoteResolver([otherFeed, orphan, padded], [show, otherShow]).match(note), { episode: undefined, podcast: show });
    const httpShow = { id: 'pod-1', feedUrl: FEED.replace('https:', 'http:') };
    assert.deepEqual(libraryNoteResolver([ep('h', { guid: 'g1' })], [httpShow]).match(note), { episode: undefined, podcast: undefined });
    const queried = { id: 'pod-1', feedUrl: `${FEED}?format=rss` };
    const h = ep('h', { guid: 'g1' });
    assert.equal(libraryNoteResolver([h], [queried]).match(note).episode, h, "the feed's query is not part of it");
  });

  it('builds a resolver again only when the library episodes or shows change', () => {
    let library = { episodes: [ep('a')], podcasts: [show] };
    const current = libraryResolverCache(() => library);
    const first = current();
    assert.equal(current(), first, 'an unchanged library is indexed once');
    // A login or address edit replaces the shows; a feed refresh replaces the episodes.
    library = { ...library, podcasts: [{ ...show, feedUrl: `${FEED}?token=t` }] };
    const edited = current();
    assert.notEqual(edited, first);
    assert.equal(edited.match(noteFor({ episodeId: 'a' })).podcast?.feedUrl, `${FEED}?token=t`);
    library = { ...library, episodes: [ep('b')] };
    assert.equal(current().match(noteFor({ episodeId: 'b' })).episode?.id, 'b');
  });

  it('reads the library addresses once per resolver, and not at all while IDs resolve', () => {
    let reads = 0;
    const counted = (id: string): LibraryEpisodeLink => {
      const base = ep(id);
      return {
        ...base,
        get mediaUrl() {
          reads += 1;
          return base.mediaUrl;
        },
      };
    };
    const resolve = libraryNoteResolver([counted('a'), counted('b'), counted('c')], [show]);
    assert.equal(resolve.match(noteFor({ episodeId: 'b' })).episode?.id, 'b');
    assert.equal(reads, 0, 'an episode ID needs no address');
    resolve.match(noteFor({}));
    const indexed = reads;
    assert.ok(indexed > 0);
    for (let i = 0; i < 5; i += 1) resolve.match(noteFor({ episodeId: `gone-${i}` }));
    assert.equal(reads, indexed, 'later notes reuse the index');
  });
});

describe('/archive/store sends feed and guid by the rule /queue uses', () => {
  it('sends the same feed address and guid, keyed by exactly what it sends', () => {
    const capture = { feedUrl: ' HTTPS://Feeds.Example.com/show.xml/ ', episodeGuid: ' g1 ', mediaUrl: 'https://cdn.example.com/a.mp3' };
    const archiveBody = buildArchiveStoreInput(capture);
    const note = makeSampleNote(capture);
    const queueBody = buildQueueNotePayload(note, queueNoteKeys(note, {}));
    // The feed as subscribed (trimmed, no fragment), so the server checks the address the app
    // reads; the key is its canonical form either way (ADR-047, review: Astra F13).
    assert.equal(archiveBody.feedUrl, 'HTTPS://Feeds.Example.com/show.xml/');
    assert.equal(archiveBody.guid, 'g1');
    assert.equal(queueBody.feedUrl, archiveBody.feedUrl);
    assert.equal(queueBody.guid, archiveBody.guid);
    const sentKey = computeEpisodeKey({ feedUrl: archiveBody.feedUrl, guid: archiveBody.guid });
    assert.equal(archiveBody.episodeKey, sentKey);
    assert.equal(queueBody.episodeKey, sentKey);
  });
});

// ---------------------------------------------------------------------------
// Runtime NotesStorage / NotesService / Search-Merge Integration Harness
// ---------------------------------------------------------------------------

interface NotesRuntimeHarness {
  tmpRoot: string;
  /** The store billing module of this device; a test may replace its functions. */
  storeKitStub: { unfinishedTransactions: () => Promise<unknown[]> };
  /** A module of the app as the notes service sees it (the same instance), by path from the repo root. */
  loadModule: (relPath: string) => Record<string, unknown>;
  /** Writes a raw `notes_kv` row, as an earlier build stored it. */
  writeKv: (key: string, value: string) => void;
  /** A raw `notes_kv` value, null when there is no row. */
  readKv: (key: string) => string | null;
  /** Runs raw SQL on the notes database, as an interrupted or older build left it. */
  runSql: (sql: string) => void;
  /** The wallet epoch the harness's notes service advances. */
  walletEpoch: EpochCounter;
  docsDir: string;
  secureStore: Map<string, string>;
  secureStoreApi: {
    getItemAsync: (key: string) => Promise<string | null>;
    setItemAsync: (key: string, value: string) => Promise<void>;
    deleteItemAsync: (key: string) => Promise<void>;
  };
  setDbRunError: (err: Error | null) => void;
  sharedFiles: string[];
  openedUrls: string[];
  alerts: {
    title: string;
    message?: string;
    buttons?: { text?: string; style?: string; onPress?: () => unknown }[];
  }[];
  routerPushes: string[];
  bumpPlayIntent: () => void;
  setBeforeMoveHook: (fn: ((srcPath: string, destPath: string) => void) | null) => void;
  /** Runs before every whole-file read; throw from it to fail the read. */
  setBeforeReadHook: (fn: ((filePath: string) => void) | null) => void;
  /** Runs before every file write; throw from it to fail the write. */
  setBeforeWriteHook: (fn: ((filePath: string) => void) | null) => void;
  /** Runs before every file delete; throw from it to fail the delete. */
  setBeforeDeleteHook: (fn: ((filePath: string) => void) | null) => void;
  /** A cold start on the same disk, SQLite and SecureStore: the modules load afresh. */
  relaunch: () => Pick<NotesRuntimeHarness, 'notesStorage' | 'notesService'>;
  execStatements: string[];
  appState: { currentState: string };
  /** The player store stub: network state, and how often archive progress was cleared. */
  pineStoreState: {
    initialized?: boolean;
    networkBlockKind: 'none' | 'offline' | 'wifi_only';
    archiveProgressClears: number;
    /** The library's episodes as the player store holds them (DAI alignment / deferred capture read live state). */
    episodes?: Record<string, unknown>[];
    /** The library's podcasts as the player store holds them. */
    podcasts?: Record<string, unknown>[];
    /** Optional store action overrides for Notes play/redownload tests. */
    refreshPodcast?: (podcastId: string, force?: boolean) => Promise<void>;
    subscribeToFeed?: (feedUrl: string, credentials?: unknown, options?: unknown) => Promise<void>;
    downloadEpisode?: (episodeId: string, options?: unknown) => Promise<void>;
    playEpisode?: (episodeId: string, options?: unknown) => Promise<void>;
    /** Fires subscribed `usePineStore` listeners (e.g. `watchNetworkRecovery`) with a previous snapshot. */
    emitChange?: (prev: Record<string, unknown>) => void;
    /** The native DAI decoder: absent unless a test sets one. */
    fingerprintWindow?: (fileUri: string, startSec: number, durationSec: number, phases: number, deadlineMs: number) => Promise<unknown>;
    /** Calls to the native module's cancel and release; `hashFails`: the next hashes fail. */
    audioAlignCancels?: number;
    hashFails?: boolean;
    /** The app runs on Android, installed from Google Play (read when the app starts). */
    googlePlayInstall?: boolean;
    audioAlignReleases?: number;
  };
  notesStorage: {
    moveLegacyNoteFiles: (notes: EpisodeNote[], save: (note: EpisodeNote, from: string) => Promise<boolean>) => Promise<number>;
    NotesStorage: {
      deleteNote: (key: string) => Promise<void>;
      updateNoteLocalFilename: (key: string, to: string, from: string) => Promise<boolean>;
      getPersonalNoteByKey: (key: string) => Promise<unknown>;
      loadAllNotes: () => Promise<EpisodeNote[]>;
      loadPendingTopups: () => Promise<unknown[]>;
      loadTopups: () => Promise<{ id: string; amountMicros: number }[]>;
      loadStoredPreferences: () => Promise<unknown>;
      savePreferences: (prefs: unknown) => Promise<void>;
      hasPendingTopupsHint: () => boolean | null;
      upsertPendingTopup: (rec: Record<string, unknown>) => Promise<void>;
      removePendingTopup: (invoiceId: string) => Promise<void>;
      upsertNote: (note: EpisodeNote, others?: readonly EpisodeNote[]) => Promise<EpisodeNote>;
      getNoteById: (idOrKey: string) => Promise<EpisodeNote | null>;
      savePersonalNote: (note: {
        episodeKey: string;
        markdown: string;
        podcastTitle: string;
        episodeTitle: string;
        publishedAt: number;
        createdAt: number;
        updatedAt: number;
      }) => Promise<unknown>;
      loadWalletState: () => Promise<NotesWalletState>;
      saveWalletState: (wallet: NotesWalletState, options?: { clearKey?: boolean }) => Promise<void>;
      loadArchivedEpisodes: () => Promise<{ wallet: string | null; items: { episodeKey: string }[] }>;
      saveArchivedEpisodes: (items: unknown[], wallet: string | null) => Promise<void>;
      loadExtraSpendingCharges: () => Promise<
        { id: string; title: string; showTitle: string; costMicros: number; at: number }[]
      >;
    };
    loadPersistedCreditKey: () => Promise<string | null>;
    savePersistedCreditKey: (key: string) => Promise<void>;
    findMissedCreditKey: () => Promise<string | null>;
    writeNoteMarkdownFile: (
      note: EpisodeNote,
      bookmarks?: BookmarkLike[],
      others?: readonly EpisodeNote[],
      personal?: { markdown: string } | null
    ) => Promise<{ uri: string; filename: string; markdown: string }>;
    syncAllReadyNotesToMarkdownFiles: (
      notes: EpisodeNote[],
      bookmarks?: Record<string, BookmarkLike[]>,
      personal?: Record<string, { episodeKey: string; markdown: string }>
    ) => Promise<{ count: number; directoryUri: string; updatedFilenames: Record<string, string> }>;
  };
  notesService: {
    shareNoteFile: (note: EpisodeNote) => Promise<{ filename: string }>;
    copyNoteMarkdown: (note: EpisodeNote) => Promise<boolean>;
    findLibraryEpisodeForNote: (note: EpisodeNote) => { podcast?: { id: string } };
    findOwnLibraryEpisodeForNote: (note: EpisodeNote) => { podcast?: { id: string } };
    usePineNotesStore: {
      getState: () => {
        initialized: boolean;
        onEpisodeListened: (input: EpisodeNote) => Promise<EpisodeNote | null>;
        notes: EpisodeNote[];
        notesByKey: Record<string, EpisodeNote>;
        isPollingJobs: boolean;
        personalNotes: Record<string, { episodeKey: string; markdown: string; isPrivateFeed?: boolean }>;
        wallet: NotesWalletState;
        archivedEpisodes: { episodeKey: string }[];
        isRefreshingArchive: boolean;
        refreshArchiveList: () => Promise<void>;
        restoreCreditKey: (rawKey: string, acceptedRisk?: string | null) => Promise<NotesWalletState>;
        topupsLogged: number;
        adoptBackupCreditKey: (rawKey: string, mayReplace?: (localKey: string | null) => boolean) => Promise<string>;
        archiveEpisodeNow: (input: Record<string, unknown>) => Promise<unknown>;
        getArchivedMediaUrl: (episodeKey: string, options?: { ownKey?: boolean }) => Promise<{ kind: string }>;
        removeArchivedEpisode: (episodeKey: string, epoch?: number) => Promise<boolean>;
        lastError: string | null;
        initializeNotes: () => Promise<void>;
        refreshWalletBalance: () => Promise<NotesWalletState>;
        ensureWalletCreated: () => Promise<string>;
        disconnectCreditKey: () => Promise<void>;
        applyTopupResult: (params: {
          creditKey?: string;
          balanceMicros: number;
          balanceUsd?: number;
          creditedMicros?: number;
          askedAtSeq?: number;
        }) => Promise<{ applied: boolean; wallet: NotesWalletState }>;
        reconcilePendingTopups: () => Promise<{ settledCount: number; processingIds: readonly string[] }>;
        settleTopupInvoice: (
          invoice: { invoiceId: string; creditKey?: string; amountUsd: number },
          status: { status: string; settled: boolean; credited: boolean; balanceMicros?: number; balanceUsd?: number }
        ) => Promise<{ applied: boolean; wallet: NotesWalletState }>;
        pollPendingJobs: (options?: {
          silent?: boolean;
          reconcileTopups?: boolean;
        }) => Promise<{ completed: number; failed: number }>;
        pauseJobPolling: () => void;
        resumeJobPollingIfNeeded: () => void;
        savePersonalNote: (input: {
          episodeKey: string;
          markdown: string;
          podcastTitle: string;
          episodeTitle: string;
          publishedAt: number;
        }) => Promise<unknown>;
      };
      setState: (patch: Record<string, unknown>) => void;
      subscribe: (listener: (state: Record<string, unknown>) => void) => () => void;
    };
    exportAllNotesMarkdown: (notes: EpisodeNote[]) => Promise<{
      exportedCount: number;
      syncedFileCount: number;
      directoryUri: string;
    }>;
    exportAudioClipMp3: (
      note: EpisodeNote,
      clip: { title: string; startSec: number; endSec: number; quote?: string }
    ) => Promise<{ method: string; filename?: string; reason?: string }>;
    playOrRedownloadFromNote: (
      note: EpisodeNote,
      options: {
        mode: 'play' | 'download';
        startPositionSec?: number;
        clipEndMs?: number;
        bypassWifiCheck?: boolean;
        allowResubscribe?: boolean;
      }
    ) => Promise<{ action: string; episodeId?: string; message?: string }>;
    playClipFromNote: (
      note: EpisodeNote,
      startSec: number,
      endSec: number,
      options?: { allowResubscribe?: boolean }
    ) => Promise<{ action: string; episodeId?: string; message?: string }>;
    quoteLightningTopup: (
      amountUsd: number,
      stillWanted: () => boolean
    ) => Promise<{ blocked: string | null; payment?: { invoiceId: string; creditKey?: string } | null }>;
    appStoreCredits: ReturnType<typeof createAppStoreService>;
    dropUnpaidTopup: (record: { invoiceId: string; expiresAtMs: number }, status: string) => Promise<boolean>;
  };
  mergePersonalSearchHits: (
    primaryHits: readonly { note: EpisodeNote; score: number; matchReason: string; source: 'local' | 'ai_rerank' }[],
    personalHits: readonly { note: EpisodeNote; score: number; matchReason: string; source: 'local' | 'ai_rerank' }[],
    limit?: number
  ) => { note: EpisodeNote; score: number; matchReason: string; source: 'local' | 'ai_rerank' }[];
  cleanup: () => void;
}

// Cache only compiled code for this test file. Each harness has its own exports and
// mocks. A relaunch rebuilds the exports against the same simulated device.
const notesRuntimeScripts = new Map<string, vm.Script>();

function notesRuntimeScript(resolved: string): vm.Script {
  const cached = notesRuntimeScripts.get(resolved);
  if (cached) return cached;

  const source = fs.readFileSync(resolved, 'utf8');
  const transpiled = ts.transpileModule(source, {
    fileName: resolved,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
      jsx: ts.JsxEmit.React,
    },
  }).outputText;

  const script = new vm.Script(
    `(function (exports, require, module, __filename, __dirname) {\n${transpiled}\n})`,
    { filename: resolved }
  );
  notesRuntimeScripts.set(resolved, script);
  return script;
}

function createNotesRuntimeHarness(): NotesRuntimeHarness {
  const repoRoot = path.resolve(__dirname, '../../..');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'spruce-notes-runtime-'));
  const docsDir = path.join(tmpRoot, 'docs');
  const cacheDir = path.join(tmpRoot, 'cache');
  fs.mkdirSync(docsDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });

  const secureStore = new Map<string, string>();
  const sharedFiles: string[] = [];
  const openedUrls: string[] = [];
  const alerts: NotesRuntimeHarness['alerts'] = [];
  const routerPushes: string[] = [];
  let playIntentSeq = 1;
  const sqliteDb = new DatabaseSync(':memory:');
  const execStatements: string[] = [];
  const appState = { currentState: 'active' };
  const pineStoreListeners = new Set<(next: Record<string, unknown>, prev: Record<string, unknown>) => void>();
  const getPineStoreSnapshot = () => ({
    initialized: pineStoreState.initialized ?? true,
    episodes: pineStoreState.episodes ?? [],
    podcasts: pineStoreState.podcasts ?? [],
    playback: { currentEpisodeId: null, isPlaying: false, queueEpisodeIds: [] },
    networkBlockKind: pineStoreState.networkBlockKind,
    refreshPodcast: async (podcastId: string, force?: boolean) => {
      await pineStoreState.refreshPodcast?.(podcastId, force);
    },
    subscribeToFeed: async (feedUrl: string, credentials?: unknown, options?: unknown) => {
      await pineStoreState.subscribeToFeed?.(feedUrl, credentials, options);
    },
    downloadEpisode: async (episodeId: string, options?: unknown) => {
      await pineStoreState.downloadEpisode?.(episodeId, options);
    },
    playEpisode: async (episodeId: string, options?: unknown) => {
      await pineStoreState.playEpisode?.(episodeId, options);
    },
    clearArchiveProgress: async () => {
      pineStoreState.archiveProgressClears += 1;
    },
    setArchiveProgressWallet: () => {},
    archiveListChanged: () => {},
  });
  const pineStoreState: NotesRuntimeHarness['pineStoreState'] = {
    initialized: true,
    networkBlockKind: 'none',
    archiveProgressClears: 0,
    emitChange: (prev) => {
      const next = getPineStoreSnapshot();
      const prevSnapshot = { ...next, ...prev };
      for (const listener of pineStoreListeners) listener(next, prevSnapshot);
    },
  };
  let beforeMoveHook: ((srcPath: string, destPath: string) => void) | null = null;
  let beforeReadHook: ((filePath: string) => void) | null = null;
  let beforeWriteHook: ((filePath: string) => void) | null = null;
  let beforeDeleteHook: ((filePath: string) => void) | null = null;

  const toFsPath = (uri: string): string => (uri.startsWith('file://') ? uri.slice('file://'.length) : uri);
  const toUri = (fsPath: string): string => (fsPath.startsWith('file://') ? fsPath : `file://${fsPath}`);

  function joinPaths(parts: (string | { uri: string })[]): string {
    const segs = parts.map((p) => (typeof p === 'string' ? toFsPath(p) : toFsPath(p.uri)));
    return path.join(...segs);
  }

  class MockDirectory {
    uri: string;
    constructor(...uris: (string | { uri: string })[]) {
      this.uri = toUri(joinPaths(uris));
    }
    get exists(): boolean {
      const p = toFsPath(this.uri);
      return fs.existsSync(p) && fs.statSync(p).isDirectory();
    }
    create(): void {
      fs.mkdirSync(toFsPath(this.uri), { recursive: true });
    }
    list(): MockFile[] {
      const p = toFsPath(this.uri);
      if (!fs.existsSync(p)) return [];
      return fs.readdirSync(p).map((entry) => new MockFile(this, entry));
    }
    delete(): void {
      fs.rmSync(toFsPath(this.uri), { recursive: true, force: true });
    }
  }

  class MockFile {
    uri: string;
    constructor(...uris: (string | { uri: string })[]) {
      this.uri = toUri(joinPaths(uris));
    }
    get exists(): boolean {
      const p = toFsPath(this.uri);
      return fs.existsSync(p) && fs.statSync(p).isFile();
    }
    create(opts?: { overwrite?: boolean }): void {
      const p = toFsPath(this.uri);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      if (!opts?.overwrite && fs.existsSync(p)) {
        throw new Error(`File exists: ${p}`);
      }
      fs.writeFileSync(p, '');
    }
    async write(content: string | Uint8Array): Promise<void> {
      beforeWriteHook?.(toFsPath(this.uri));
      fs.writeFileSync(toFsPath(this.uri), content);
    }
    async text(): Promise<string> {
      beforeReadHook?.(toFsPath(this.uri));
      return fs.readFileSync(toFsPath(this.uri), 'utf8');
    }
    /** expo-file-system's random-access handle, as the local audio hash reads it. */
    open(): { size: number; offset: number; readBytes: (n: number) => Promise<Uint8Array>; close: () => void } {
      const bytes = fs.readFileSync(toFsPath(this.uri));
      return {
        size: bytes.length,
        offset: 0,
        async readBytes(n: number) {
          const out = new Uint8Array(bytes.subarray(this.offset, this.offset + n));
          this.offset += out.length;
          return out;
        },
        close: () => {},
      };
    }
    delete(): void {
      beforeDeleteHook?.(toFsPath(this.uri));
      fs.unlinkSync(toFsPath(this.uri));
    }
    async move(dest: MockFile, opts?: { overwrite?: boolean }): Promise<void> {
      const srcPath = toFsPath(this.uri);
      const destPath = toFsPath(dest.uri);
      if (fs.existsSync(destPath)) {
        if (!opts?.overwrite) throw new Error(`Destination exists: ${destPath}`);
        // As expo-file-system does natively: the destination is deleted, then the file moved.
        beforeDeleteHook?.(destPath);
        fs.unlinkSync(destPath);
      }
      beforeMoveHook?.(srcPath, destPath);
      fs.renameSync(srcPath, destPath);
      this.uri = dest.uri;
    }
  }

  let dbRunError: Error | null = null;
  const fakeDb = {
    execAsync: async (source: string) => {
      execStatements.push(source);
      sqliteDb.exec(source);
    },
    runAsync: async (source: string, params: (string | number | null)[] = []) => {
      if (dbRunError) throw dbRunError;
      return {
        changes: Number(sqliteDb.prepare(source).run(...params).changes),
      };
    },
    getFirstAsync: async <T>(source: string, params: (string | number | null)[] = []) =>
      (sqliteDb.prepare(source).get(...params) as T | undefined) ?? null,
    getAllAsync: async <T>(source: string, params: (string | number | null)[] = []) =>
      sqliteDb.prepare(source).all(...params) as T[],
  };

  const secureStoreApi = {
    AFTER_FIRST_UNLOCK: 'AFTER_FIRST_UNLOCK',
    getItemAsync: async (key: string) => secureStore.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => {
      secureStore.set(key, value);
    },
    deleteItemAsync: async (key: string) => {
      secureStore.delete(key);
    },
  };

  const nodeRequire = createRequire(__filename);

  const stubs: Record<string, unknown> = {
    'expo-sqlite': { openDatabaseAsync: async () => fakeDb },
    'expo-secure-store': secureStoreApi,
    'expo-file-system': {
      Directory: MockDirectory,
      File: MockFile,
      FileMode: { ReadOnly: 'r' },
      Paths: { document: toUri(docsDir), cache: toUri(cacheDir) },
    },
    'expo-sharing': {
      isAvailableAsync: async () => true,
      shareAsync: async (uri: string) => {
        sharedFiles.push(uri);
      },
    },
    'expo-haptics': {
      ImpactFeedbackStyle: { Light: 'light', Medium: 'medium', Heavy: 'heavy' },
      NotificationFeedbackType: { Success: 'success', Warning: 'warning', Error: 'error' },
      selectionAsync: async () => {},
      impactAsync: async () => {},
      notificationAsync: async () => {},
    },
    'expo-router': {
      router: {
        push: (href: string) => {
          routerPushes.push(href);
        },
      },
    },
    'react-native': {
      Platform: {
        get OS() {
          return pineStoreState.googlePlayInstall ? 'android' : 'ios';
        },
      },
      AppState: appState,
      AccessibilityInfo: { announceForAccessibility: () => {} },
      Alert: {
        alert: (
          title: string,
          message?: string,
          buttons?: { text?: string; style?: string; onPress?: () => unknown }[]
        ) => {
          alerts.push({ title, message, buttons });
        },
      },
      Clipboard: { setString: () => {} },
      Linking: {
        openURL: async (url: string) => {
          openedUrls.push(url);
        },
      },
      Share: { share: async () => ({ action: 'sharedAction' }) },
    },
    react: {
      useCallback: <T>(fn: T) => fn,
      useEffect: () => {},
      useMemo: <T>(fn: () => T) => fn(),
      useRef: <T>(initial: T) => ({ current: initial }),
      useState: <T>(initial: T) => [initial, () => {}],
      useSyncExternalStore: <T>(_subscribe: unknown, getSnapshot: () => T) => getSnapshot(),
    },
    zustand: {
      create: <T>(initializer: unknown) => {
        const { createStore } = nodeRequire('zustand/vanilla') as {
          createStore: (init: unknown) => {
            getState: () => T;
            setState: unknown;
            subscribe: unknown;
            getInitialState?: () => T;
          };
        };
        const api = createStore(initializer);
        const hook = (selector?: (state: T) => unknown) =>
          selector ? selector(api.getState()) : api.getState();
        return Object.assign(hook, api);
      },
      useStore: <T>(api: { getState: () => T }, selector?: (state: T) => unknown) =>
        selector ? selector(api.getState()) : api.getState(),
    },
  };

  const storeKitStub = {
    isStoreKitAvailable: () => false,
    loadProducts: async () => [],
    purchase: async () => ({ status: 'cancelled' }),
    finishTransaction: async () => true,
    unfinishedTransactions: async (): Promise<unknown[]> => [],
    addTransactionUpdateListener: () => null,
  };

  const adTimesServices: import('../notes/adTimesService').AdTimesService[] = [];
  const moduleCache = new Map<string, { exports: Record<string, unknown> }>();

  function loadTsModule(absFilePath: string): Record<string, unknown> {
    const resolved = absFilePath.endsWith('.ts') || absFilePath.endsWith('.tsx')
      ? absFilePath
      : fs.existsSync(`${absFilePath}.ts`)
        ? `${absFilePath}.ts`
        : `${absFilePath}.tsx`;
    const cached = moduleCache.get(resolved);
    if (cached) return cached.exports;

    const mod: { exports: Record<string, unknown> } = { exports: {} };
    moduleCache.set(resolved, mod);

    const localRequire = (spec: string): unknown => {
      if (Object.prototype.hasOwnProperty.call(stubs, spec)) {
        return stubs[spec];
      }
      if (spec.endsWith('modules/spruce-storekit')) {
        return storeKitStub;
      }
      if (spec.endsWith('modules/spruce-audio-align')) {
        return {
          isAudioAlignAvailable: () => Boolean(pineStoreState.fingerprintWindow),
          fingerprintWindow: async (fileUri: string, startSec: number, durationSec: number, phases: number, deadlineMs: number) => {
            if (!pineStoreState.fingerprintWindow) throw new Error('The audio decoder is not in this build.');
            return pineStoreState.fingerprintWindow(fileUri, startSec, durationSec, phases, deadlineMs);
          },
          // As the native module: SHA-256 of every byte of the file now at that address.
          fileContentHash: async (fileUri: string) => {
            if (pineStoreState.hashFails) throw Object.assign(new Error('cancelled'), { code: 'ERR_AUDIO_WINDOW_CANCELLED' });
            return crypto.createHash('sha256').update(fs.readFileSync(toFsPath(fileUri))).digest('hex');
          },
          cancelFingerprinting: () => {
            pineStoreState.audioAlignCancels = (pineStoreState.audioAlignCancels ?? 0) + 1;
          },
          releaseDecoder: () => {
            pineStoreState.audioAlignReleases = (pineStoreState.audioAlignReleases ?? 0) + 1;
          },
        };
      }
      if (spec.endsWith('modules/spruce-play-billing')) {
        return {
          isPlayBillingAvailable: () => false,
          isInstalledFromGooglePlay: () => Boolean(pineStoreState.googlePlayInstall),
          loadProducts: async () => [],
          purchase: async () => ({ status: 'cancelled' }),
          finishTransaction: async () => false,
          unfinishedTransactions: async () => [],
          addTransactionUpdateListener: () => null,
        };
      }
      if (spec.endsWith('store/usePineStore')) {
        return {
          usePineStore: {
            getState: getPineStoreSnapshot,
            subscribe: (listener: (next: Record<string, unknown>, prev: Record<string, unknown>) => void) => {
              pineStoreListeners.add(listener);
              return () => {
                pineStoreListeners.delete(listener);
              };
            },
          },
          beginListenerTap: () => {
            playIntentSeq += 1;
            const mark = playIntentSeq;
            return { intent: mark, release: () => {} };
          },
          getPlayIntentMark: () => playIntentSeq,
          isPlayIntentCurrent: (mark: number) => mark === playIntentSeq,
          noListenerActionSince: (mark: number) => mark === playIntentSeq,
          canSeekCurrentInPlace: () => false,
          getMeasuredDurationMs: () => 0,
          getPlaybackGeneration: () => 1,
          nextEpisodeIdToPlay: () => null,
        };
      }
      if (spec.endsWith('useSuperSearch')) {
        return { useSuperSearchTerms: () => [] };
      }
      if (spec.startsWith('.')) {
        const target = path.resolve(path.dirname(resolved), spec);
        if (fs.existsSync(`${target}.ts`) || fs.existsSync(`${target}.tsx`)) {
          return loadTsModule(target);
        }
        if (target.endsWith('.json') && fs.existsSync(target)) {
          return JSON.parse(fs.readFileSync(target, 'utf8'));
        }
        if (fs.existsSync(`${target}.json`)) {
          return JSON.parse(fs.readFileSync(`${target}.json`, 'utf8'));
        }
      }
      return nodeRequire(spec);
    };

    const fn = notesRuntimeScript(resolved).runInThisContext() as (
      exports: Record<string, unknown>,
      req: (spec: string) => unknown,
      moduleObj: { exports: Record<string, unknown> },
      filename: string,
      dirname: string
    ) => void;
    fn(mod.exports, localRequire, mod, resolved, path.dirname(resolved));
    if (resolved === path.join(repoRoot, 'src/engine/notes/adTimesService.ts')) {
      // Keep the real service and its timers. Track each launch so teardown can
      // cancel retries that would otherwise fire after the test's mocks are gone.
      const api = mod.exports as typeof import('../notes/adTimesService');
      const create = api.createAdTimesService;
      api.createAdTimesService = (deps) => {
        const service = create(deps);
        adTimesServices.push(service);
        return service;
      };
    }
    return mod.exports;
  }

  const loadNotesModules = () => ({
    notesStorage: loadTsModule(
      path.join(repoRoot, 'src/engine/notes/notesStorage.ts')
    ) as unknown as NotesRuntimeHarness['notesStorage'],
    notesService: loadTsModule(
      path.join(repoRoot, 'src/engine/notes/notesService.ts')
    ) as unknown as NotesRuntimeHarness['notesService'],
  });
  const { notesStorage, notesService } = loadNotesModules();
  const useNotesSearch = loadTsModule(
    path.join(repoRoot, 'src/components/notes/useNotesSearch.ts')
  ) as unknown as { mergePersonalSearchHits: NotesRuntimeHarness['mergePersonalSearchHits'] };
  const { walletEpoch } = loadTsModule(
    path.join(repoRoot, 'src/engine/notes/walletEpoch.ts')
  ) as unknown as { walletEpoch: EpochCounter };

  return {
    tmpRoot,
    loadModule: (relPath) => loadTsModule(path.join(repoRoot, relPath)),
    writeKv: (key, value) => {
      sqliteDb
        .prepare('INSERT INTO notes_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(key, value);
    },
    readKv: (key) =>
      (sqliteDb.prepare('SELECT value FROM notes_kv WHERE key = ?').get(key) as { value: string } | undefined)?.value ??
      null,
    runSql: (sql) => {
      sqliteDb.exec(sql);
    },
    walletEpoch,
    storeKitStub,
    docsDir,
    secureStore,
    secureStoreApi,
    setDbRunError: (err) => {
      dbRunError = err;
    },
    sharedFiles,
    openedUrls,
    alerts,
    routerPushes,
    bumpPlayIntent: () => {
      playIntentSeq += 1;
    },
    setBeforeReadHook: (fn) => {
      beforeReadHook = fn;
    },
    setBeforeMoveHook: (fn) => {
      beforeMoveHook = fn;
    },
    setBeforeWriteHook: (fn) => {
      beforeWriteHook = fn;
    },
    setBeforeDeleteHook: (fn) => {
      beforeDeleteHook = fn;
    },
    relaunch: () => {
      moduleCache.clear();
      return loadNotesModules();
    },
    execStatements,
    appState,
    pineStoreState,
    notesStorage,
    notesService,
    mergePersonalSearchHits: useNotesSearch.mergePersonalSearchHits,
    cleanup: () => {
      for (const service of adTimesServices) service.stopAll();
      sqliteDb.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    },
  };
}

describe('Markdown ownership and export privacy', () => {
  const note = makeSampleNote({ localMdFilename: 'Show/Copy.md' });
  const key = note.episodeKey;
  const marker = 'episode_key: "' + key + '"';
  const personal = {
    episodeKey: key, episodeTitle: note.episodeTitle, podcastTitle: note.podcastTitle,
    publishedAt: note.publishedAt, feedUrl: note.feedUrl, markdown: 'My text', isPrivateFeed: true,
    createdAt: 1, updatedAt: 2,
  };
  const subscription = { id: note.podcastId, feedUrl: note.feedUrl, settings: { hasPassword: true } };
  const location = (h: NotesRuntimeHarness, name = 'Show/Copy.md') => path.join(h.docsDir, 'pine_notes', name);
  const readyStore = (h: NotesRuntimeHarness, ready = note) => {
    const store = h.notesService.usePineNotesStore;
    store.setState({ initialized: true, notes: [ready], notesByKey: { [key]: ready } });
    return store;
  };
  const protectedText = (text: string) => {
    assert.ok(text.includes('episode_key: "private-v1:'));
    assert.ok(!text.includes(key));
    assert.ok(!text.includes(note.feedUrl));
  };

  it('rejects quoted body keys after YAML terminators and ambiguous or malformed headers', () => {
    const other = '"other"';
    for (const header of [
      'title: "Other"\n...', 'title: "Other"\n---  ', 'title: "Other"\n...  ',
      '"episode_key": ' + other, "'episode_key': " + other, 'episode_key : ' + other,
      'title: "unclosed', '  episode_key: ' + other, '<<: *alias',
    ]) {
      const text = '---\n' + header + '\n' + marker + '\n---\n';
      assert.notEqual(resolveUniqueNoteFilename('Copy.md', key, text), 'Copy.md', header);
    }
    for (const end of ['---  ', '... ', '...']) {
      const text = '\uFEFF---\r\n' + marker + '\r\n' + end + '\r\n' + marker;
      assert.equal(resolveUniqueNoteFilename('Copy.md', key, text), 'Copy.md');
    }
  });

  it('keeps a complete temporary copy when replacement and fallback both fail', async () => {
    const h = createNotesRuntimeHarness();
    try {
      const first = await h.notesStorage.writeNoteMarkdownFile(note);
      const updated = { ...note, summary: 'New text' };
      const target = location(h);
      h.setBeforeMoveHook(() => { throw new Error('move failed'); });
      h.setBeforeWriteHook(file => { if (file === target) throw new Error('disk full'); });
      await assert.rejects(h.notesStorage.writeNoteMarkdownFile(updated), /disk full|move failed/);
      const folder = path.dirname(target);
      const copies = fs.readdirSync(folder).filter(name => name.endsWith('.tmp'));
      assert.equal(copies.length, 1);
      assert.notEqual(first.markdown, generateNoteMarkdown(updated));
      assert.equal(fs.readFileSync(path.join(folder, copies[0]), 'utf8'), generateNoteMarkdown(updated));
      assert.equal(fs.existsSync(target), false);
    } finally {
      h.cleanup();
    }
  });

  for (const foreign of [true, false]) {
    it('keeps both migration copies when the source ' + (foreign ? 'belongs to another episode' : 'has different edits'), async () => {
      const h = createNotesRuntimeHarness();
      try {
        const flat = { ...note, localMdFilename: 'Old.md', isPrivateFeed: true };
        await h.notesStorage.NotesStorage.upsertNote(flat);
        const move = planNoteFileMoves([flat])[0];
        const src = location(h, move.from);
        const dst = location(h, move.to);
        const older = generateNoteMarkdown(foreign ? makeSampleNote({ episodeGuid: 'other' }) : note);
        const newer = generateNoteMarkdown(flat);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.writeFileSync(src, older);
        fs.writeFileSync(dst, newer);
        await h.notesStorage.moveLegacyNoteFiles([flat], async () => true);
        assert.equal(fs.readFileSync(dst, 'utf8'), newer);
        assert.equal(fs.readFileSync(src, 'utf8'), older);
      } finally {
        h.cleanup();
      }
    });
  }

  it('deleting a stale row preserves a foreign file after a failed filename update', async () => {
    const h = createNotesRuntimeHarness();
    try {
      const db = h.notesStorage.NotesStorage;
      const saved = await db.upsertNote(note);
      const foreign = generateNoteMarkdown(makeSampleNote({ episodeGuid: 'another' }));
      fs.writeFileSync(location(h), foreign);
      h.setDbRunError(new Error('stale name'));
      const shared = await h.notesService.shareNoteFile(saved);
      assert.notEqual(shared.filename, note.localMdFilename);
      assert.equal((await db.getNoteById(key))?.localMdFilename, note.localMdFilename);
      h.setDbRunError(null);
      await db.deleteNote(key);
      assert.equal(fs.readFileSync(location(h), 'utf8'), foreign);
      assert.equal(await db.getNoteById(key), null);
    } finally {
      h.cleanup();
    }
  });

  it('reuses a permanent file for cached headerless Markdown but leaves the listener’s copy alone', async () => {
    const h = createNotesRuntimeHarness();
    try {
      const body = '# Stored copy\n';
      const cached = { ...note, notesMarkdown: body };
      fs.mkdirSync(path.dirname(location(h)), { recursive: true });
      fs.writeFileSync(location(h), body);
      const saved = await h.notesService.shareNoteFile(cached);
      assert.notEqual(saved.filename, note.localMdFilename);
      for (let repeat = 0; repeat < 2; repeat++) {
        assert.deepEqual(await h.notesService.shareNoteFile({ ...cached, localMdFilename: saved.filename }), saved);
      }
      assert.equal(fs.readFileSync(location(h), 'utf8'), body);
      assert.ok(fs.readFileSync(location(h, saved.filename), 'utf8').includes(marker));
      assert.equal(fs.readdirSync(path.dirname(location(h))).length, 2);
      assert.equal(fs.readFileSync(new URL(h.sharedFiles[0]), 'utf8'), body);
    } finally {
      h.cleanup();
    }
  });

  it('migrates an owned file once and deletes only the owned copy', async () => {
    const h = createNotesRuntimeHarness();
    try {
      const db = h.notesStorage.NotesStorage;
      const saved = await db.upsertNote({ ...note, isPrivateFeed: true, localMdFilename: 'Old.md' });
      const target = planNoteFileMoves([saved])[0].to;
      const text = fs.readFileSync(location(h, 'Old.md'), 'utf8');
      const count = await h.notesStorage.moveLegacyNoteFiles([saved], (moved, from) =>
        db.updateNoteLocalFilename(key, moved.localMdFilename!, from)
      );
      assert.equal(count, 1);
      assert.equal(fs.readFileSync(location(h, target), 'utf8'), text);
      assert.ok(!fs.existsSync(location(h, 'Old.md')));
      await db.deleteNote(key);
      assert.ok(!fs.existsSync(location(h, target)));
    } finally {
      h.cleanup();
    }
  });

  it('remembers a restored personal note under a public subscription on save', async () => {
    const h = createNotesRuntimeHarness();
    try {
      h.pineStoreState.podcasts = [{ ...subscription, settings: {} }];
      const input = { ...personal, isPrivateFeed: undefined, episodeId: restoredEpisodeId(key) };
      const store = h.notesService.usePineNotesStore;
      await store.getState().savePersonalNote(input);
      assert.equal(store.getState().personalNotes[key].isPrivateFeed, true);
      await h.notesService.exportAllNotesMarkdown([]);
      protectedText(fs.readFileSync(new URL(h.sharedFiles[0]), 'utf8'));
    } finally {
      h.cleanup();
    }
  });

  it('persists private provenance when clearing the last personal record after unsubscribe', async () => {
    const h = createNotesRuntimeHarness();
    try {
      const db = h.notesStorage.NotesStorage;
      const saved = await db.upsertNote(note);
      const store = readyStore(h, saved);
      h.pineStoreState.podcasts = [subscription];
      const input = { ...personal, isPrivateFeed: undefined };
      await store.getState().savePersonalNote(input);
      protectedText(fs.readFileSync(location(h), 'utf8'));
      h.pineStoreState.podcasts = [];
      h.setDbRunError(new Error('read only'));
      await assert.rejects(store.getState().savePersonalNote({ ...input, markdown: '' }), /read only/);
      assert.ok(store.getState().personalNotes[key].isPrivateFeed);
      assert.ok(await db.getPersonalNoteByKey(key));
      h.setDbRunError(null);
      await store.getState().savePersonalNote({ ...input, markdown: '' });
      protectedText(fs.readFileSync(location(h), 'utf8'));
      assert.equal(store.getState().notesByKey[key].isPrivateFeed, true);
      assert.equal((await h.relaunch().notesStorage.NotesStorage.getNoteById(key))?.isPrivateFeed, true);
      await h.notesService.shareNoteFile(saved);
      protectedText(fs.readFileSync(new URL(h.sharedFiles[0]), 'utf8'));
    } finally {
      h.cleanup();
    }
  });

  for (const action of ['shareNoteFile', 'copyNoteMarkdown'] as const) {
    it('refuses ' + action + ' when personal notes failed to load', async () => {
      const h = createNotesRuntimeHarness();
      try {
        const saved = await h.notesStorage.writeNoteMarkdownFile(note, undefined, [], personal);
        readyStore(h).setState({ personalNotesLoadFailed: true, personalNotes: {} });
        await assert.rejects(h.notesService[action](note), /Personal notes did not finish loading/);
        assert.equal(fs.readFileSync(location(h), 'utf8'), saved.markdown);
        assert.deepEqual(h.sharedFiles, []);
      } finally {
        h.cleanup();
      }
    });
  }

  it('skips automatic Markdown rewrites if a personal row cannot be read', async () => {
    const h = createNotesRuntimeHarness();
    try {
      const saved = await h.notesStorage.writeNoteMarkdownFile(note, undefined, [], personal);
      const db = h.notesStorage.NotesStorage;
      db.getPersonalNoteByKey = async () => { throw new Error('read failed'); };
      await db.upsertNote(note);
      assert.equal(fs.readFileSync(location(h), 'utf8'), saved.markdown);
    } finally {
      h.cleanup();
    }
  });

  it('keeps an authenticated export private when listening refreshes an older ready note', async () => {
    const h = createNotesRuntimeHarness();
    try {
      const saved = await h.notesStorage.NotesStorage.upsertNote(note);
      const store = readyStore(h, saved);
      h.pineStoreState.podcasts = [subscription];
      await h.notesService.exportAllNotesMarkdown([saved]);
      protectedText(fs.readFileSync(location(h), 'utf8'));
      const listenedAt = note.listenedAt + 5000;
      await store.getState().onEpisodeListened({ ...note, listenedAt });
      protectedText(fs.readFileSync(location(h), 'utf8'));
      const refreshed = await h.notesStorage.NotesStorage.getNoteById(key);
      assert.equal(refreshed?.listenedAt, listenedAt);
      assert.equal(refreshed?.isPrivateFeed, true);
      assert.equal(refreshed?.episodeKey, key);
    } finally {
      h.cleanup();
    }
  });

  it('playing a restored Archive copy leaves the public note and its file as they were', async () => {
    const h = createNotesRuntimeHarness();
    try {
      const feedUrl = 'https://feeds.example.com/show.xml';
      const guid = 'public-guid-1';
      const key = computeEpisodeKey({ feedUrl, guid });
      const publicNote = makeSampleNote({
        episodeKey: key, feedUrl, episodeGuid: guid, mediaUrl: 'https://cdn.example.com/public-1.mp3', isPrivateFeed: false,
      });
      const saved = await h.notesStorage.NotesStorage.upsertNote(publicNote);
      const store = readyStore(h, saved);
      const copy = { id: `restored_${key}`, guid: `archived-copy:${key}`, podcastId: 'public-show', mediaUrl: 'file:///pine_media/copy.mp3' };
      h.pineStoreState.podcasts = [{ id: 'public-show', title: publicNote.podcastTitle, feedUrl, settings: {} }];
      h.pineStoreState.episodes = [copy];
      const listenedAt = publicNote.listenedAt + 5000;
      const after = await store.getState().onEpisodeListened({
        ...publicNote, episodeId: copy.id, episodeGuid: copy.guid, mediaUrl: copy.mediaUrl, listenedAt,
      });
      const row = await h.notesStorage.NotesStorage.getNoteById(key);
      assert.equal(after?.episodeKey, key);
      assert.equal(row?.listenedAt, listenedAt);
      assert.equal(row?.isPrivateFeed, false);
      assert.equal(row?.episodeId, publicNote.episodeId);
      assert.match(fs.readFileSync(location(h, row!.localMdFilename!), 'utf8'), /feed_url: .*feeds\.example\.com/);
    } finally {
      h.cleanup();
    }
  });

  it('uses the note’s own subscription when a public show syndicates the same audio', async () => {
    const h = createNotesRuntimeHarness();
    try {
      readyStore(h);
      const publicShow = { id: 'other', feedUrl: 'https://public.example.org/show', settings: {} };
      h.pineStoreState.podcasts = [publicShow, subscription];
      h.pineStoreState.episodes = [{ id: 'other', guid: 'other', podcastId: 'other', mediaUrl: note.mediaUrl }];
      assert.equal(h.notesService.findLibraryEpisodeForNote(note).podcast?.id, 'other');
      assert.equal(h.notesService.findOwnLibraryEpisodeForNote(note).podcast?.id, note.podcastId);
      await h.notesService.exportAllNotesMarkdown([note]);
      protectedText(fs.readFileSync(new URL(h.sharedFiles[0]), 'utf8'));
      protectedText(fs.readFileSync(location(h), 'utf8'));
    } finally {
      h.cleanup();
    }
  });
});

describe('1.0.1 runtime regression fixes (wallet key safety, .md sync, clip spend, search merge)', () => {
  const VALID_KEY = `pine_${'a'.repeat(64)}`;

  it('pre-hydration refreshWalletBalance() and saveWalletState(null) never delete a saved Recovery Key, while disconnectCreditKey() does', async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ ok: true, pricing: DEFAULT_NOTES_PRICING }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      await h.notesStorage.savePersistedCreditKey(VALID_KEY);
      assert.equal(await h.notesStorage.loadPersistedCreditKey(), VALID_KEY);
      assert.equal(h.notesService.usePineNotesStore.getState().initialized, false);

      // Pull-to-refresh or modal open BEFORE initializeNotes() finishes must NOT hit `/health` or clear the key.
      await h.notesService.usePineNotesStore.getState().refreshWalletBalance();
      assert.equal(fetchCalls, 0);
      assert.equal(await h.notesStorage.loadPersistedCreditKey(), VALID_KEY);

      // Direct saveWalletState with creditKey: null without explicit clearKey must ALSO preserve the persisted key.
      await h.notesStorage.NotesStorage.saveWalletState({
        ...EMPTY_NOTES_WALLET,
        pricing: DEFAULT_NOTES_PRICING,
      });
      assert.equal(await h.notesStorage.loadPersistedCreditKey(), VALID_KEY);

      // ensureWalletCreated() before initializeNotes() hydrates the persisted key instead of minting a new wallet.
      const ensuredKey = await h.notesService.usePineNotesStore.getState().ensureWalletCreated();
      assert.equal(ensuredKey, VALID_KEY);
      assert.equal(h.notesService.usePineNotesStore.getState().initialized, true);
      assert.equal(h.notesService.usePineNotesStore.getState().wallet.creditKey, VALID_KEY);

      await h.notesService.usePineNotesStore.getState().disconnectCreditKey();
      assert.equal(await h.notesStorage.loadPersistedCreditKey(), null);
      assert.equal(h.secureStore.size, 0);
    } finally {
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it('replaces legacy private Markdown in place and keeps two same-title notes separate', async () => {
    const h = createNotesRuntimeHarness();
    try {
      const first = makeSampleNote({ episodeKey: 'a'.repeat(64), isPrivateFeed: true, localMdFilename: 'Show/News.md' });
      const second = makeSampleNote({ episodeKey: 'a'.repeat(63) + 'b', isPrivateFeed: true, localMdFilename: 'Show/News.md' });
      const folder = path.join(h.docsDir, 'pine_notes', 'Show');
      fs.mkdirSync(folder, { recursive: true });
      const basePath = path.join(folder, 'News.md');
      const old = '---\nepisode_key: "' + first.episodeKey + '"\n---\nOld copy';
      fs.writeFileSync(basePath, old);
      const write = h.notesStorage.writeNoteMarkdownFile;
      const saved = await write({ ...first, notesMarkdown: old });
      assert.equal(saved.filename, first.localMdFilename);
      assert.ok(!saved.markdown.includes(first.episodeKey));
      assert.equal(fs.readFileSync(basePath, 'utf8'), saved.markdown);
      const other = await write(second);
      assert.notEqual(other.filename, saved.filename);
      assert.ok(!other.markdown.includes(second.episodeKey));
      assert.notEqual(other.markdown, saved.markdown);
      assert.equal((await write(first)).filename, saved.filename);
      assert.equal((await write(second)).filename, other.filename);
      assert.equal(fs.readFileSync(basePath, 'utf8'), saved.markdown);
      assert.equal(fs.readFileSync(path.join(h.docsDir, 'pine_notes', other.filename), 'utf8'), other.markdown);
      assert.equal(fs.readdirSync(folder).length, 2);
    } finally {
      h.cleanup();
    }
  });

  it('keeps a private Markdown file claimed by another episode during a write', async () => {
    const h = createNotesRuntimeHarness();
    try {
      const note = makeSampleNote({ isPrivateFeed: true, localMdFilename: 'Show/News.md' });
      const other = generateNoteMarkdown(makeSampleNote({ isPrivateFeed: true, episodeKey: 'b'.repeat(64) }));
      const file = path.join(h.docsDir, 'pine_notes', 'Show', 'News.md');
      h.setBeforeWriteHook(name => {
        if (name.endsWith('.tmp')) fs.writeFileSync(file, other);
      });
      const saved = await h.notesStorage.writeNoteMarkdownFile(note);
      assert.equal(fs.readFileSync(file, 'utf8'), other);
      assert.notEqual(saved.filename, note.localMdFilename);
    } finally {
      h.cleanup();
    }
  });

  it('upsertNote preserves ## My Notes on disk without polluting episode_notes.notes_markdown, and handles concurrent/fallback .md writes', async () => {
    const h = createNotesRuntimeHarness();
    try {
      const episodeKey = '1'.repeat(64);
      await h.notesStorage.NotesStorage.savePersonalNote({
        episodeKey,
        markdown: 'My key personal takeaway before transcription completed.',
        podcastTitle: 'Daily Tech',
        episodeTitle: 'AI Episode',
        publishedAt: Date.UTC(2026, 5, 1),
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
      });

      const readyNote = makeSampleNote({
        id: episodeKey,
        episodeKey,
        podcastTitle: 'Daily Tech',
        episodeTitle: 'AI Episode',
        publishedAt: Date.UTC(2026, 5, 1),
        notesMarkdown: '',
        localMdFilename: undefined,
      });
      const saved = await h.notesStorage.NotesStorage.upsertNote(readyNote);
      assert.ok(saved.localMdFilename);
      assert.equal(
        /^## My Notes$/m.test(saved.notesMarkdown),
        false,
        'episode_notes.notes_markdown stays free of ## My Notes'
      );

      const diskPath = path.join(h.docsDir, 'pine_notes', saved.localMdFilename);
      const diskText = fs.readFileSync(diskPath, 'utf8');
      assert.equal((diskText.match(/^## My Notes$/gm) ?? []).length, 1);
      assert.ok(diskText.includes('My key personal takeaway before transcription completed.'));

      // Re-saving via upsertNote (e.g. onEpisodeListened) keeps exactly one ## My Notes on disk and none in DB.
      const reSaved = await h.notesStorage.NotesStorage.upsertNote({
        ...saved,
        listenedAt: Date.now(),
      });
      assert.equal(/^## My Notes$/m.test(reSaved.notesMarkdown), false);
      const diskText2 = fs.readFileSync(diskPath, 'utf8');
      assert.equal((diskText2.match(/^## My Notes$/gm) ?? []).length, 1);

      // Concurrent writeNoteMarkdownFile calls use unique temp names and leave zero .tmp files behind.
      await Promise.all([
        h.notesStorage.writeNoteMarkdownFile(reSaved, undefined, [reSaved], {
          markdown: 'Concurrent edit 1',
        }),
        h.notesStorage.writeNoteMarkdownFile(reSaved, undefined, [reSaved], {
          markdown: 'Concurrent edit 2',
        }),
      ]);
      const dirEntries = fs.readdirSync(path.dirname(diskPath));
      assert.equal(
        dirEntries.some((name) => name.endsWith('.tmp')),
        false,
        'no leftover .tmp files'
      );
      assert.ok(fs.readFileSync(diskPath, 'utf8').includes('Concurrent edit 2'));

      // Simulate move failing right after deleting destination: fallback must restore the file without leaving .tmp.
      let failedOnce = false;
      h.setBeforeMoveHook((_src, dest) => {
        if (!failedOnce) {
          failedOnce = true;
          if (fs.existsSync(dest)) fs.unlinkSync(dest);
          throw new Error('simulated rename failure');
        }
      });
      await h.notesStorage.writeNoteMarkdownFile(reSaved, undefined, [reSaved], {
        markdown: 'Fallback write survived',
      });
      h.setBeforeMoveHook(null);
      assert.ok(fs.readFileSync(diskPath, 'utf8').includes('Fallback write survived'));
      assert.equal(
        fs.readdirSync(path.dirname(diskPath)).some((name) => name.endsWith('.tmp')),
        false
      );
    } finally {
      h.cleanup();
    }
  });

  it('keeps a private personal key out of the shared digest and the combined file on disk', async () => {
    const h = createNotesRuntimeHarness();
    try {
      const episodeKey = 'e'.repeat(64);
      const note = makeSampleNote({ episodeKey });
      const personal = {
        episodeKey, markdown: 'Personal text', podcastTitle: note.podcastTitle, episodeTitle: note.episodeTitle,
        publishedAt: 1, createdAt: 2, updatedAt: 3, isPrivateFeed: true,
      };
      h.notesService.usePineNotesStore.setState({
        notes: [note], notesByKey: { [episodeKey]: note }, personalNotes: { [episodeKey]: personal },
      });
      await h.notesService.exportAllNotesMarkdown([note]);
      const saved = h.notesService.usePineNotesStore.getState().notesByKey[episodeKey];
      assert.ok(saved.localMdFilename);
      const digest = fs.readFileSync(new URL(h.sharedFiles[0]), 'utf8');
      const single = fs.readFileSync(path.join(h.docsDir, 'pine_notes', saved.localMdFilename), 'utf8');
      for (const text of [digest, single]) {
        assert.ok(text.includes(personal.markdown));
        assert.ok(!text.includes(episodeKey));
      }
    } finally {
      h.cleanup();
    }
  });

  it('savePersonalNote and exportAllNotesMarkdown sync localMdFilename in store and report accurate counts', async () => {
    const h = createNotesRuntimeHarness();
    try {
      const episodeKey = '2'.repeat(64);
      const readyWithoutFile = makeSampleNote({
        id: episodeKey,
        episodeKey,
        podcastTitle: 'History Show',
        episodeTitle: 'Episode Without File',
        publishedAt: Date.UTC(2026, 6, 2),
        localMdFilename: undefined,
      });
      h.notesService.usePineNotesStore.setState({
        initialized: true,
        notes: [readyWithoutFile],
        notesByKey: { [episodeKey]: readyWithoutFile },
        personalNotes: {},
      });

      await h.notesService.usePineNotesStore.getState().savePersonalNote({
        episodeKey,
        markdown: 'First personal thought',
        podcastTitle: 'History Show',
        episodeTitle: 'Episode Without File',
        publishedAt: Date.UTC(2026, 6, 2),
      });
      const afterPersonal = h.notesService.usePineNotesStore.getState();
      assert.ok(afterPersonal.notesByKey[episodeKey].localMdFilename);
      assert.equal(
        afterPersonal.notes[0].localMdFilename,
        afterPersonal.notesByKey[episodeKey].localMdFilename
      );

      // Personal-only export succeeds and reports syncedFileCount = 0, exportedCount = 1.
      const personalOnlyKey = '3'.repeat(64);
      h.notesService.usePineNotesStore.setState({
        notes: [],
        notesByKey: {},
        personalNotes: {
          [personalOnlyKey]: {
            episodeKey: personalOnlyKey,
            markdown: 'Standalone note only',
            podcastTitle: 'Solo Show',
            episodeTitle: 'Solo Ep',
            publishedAt: Date.UTC(2026, 6, 3),
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_000,
          },
        },
      });
      const personalExport = await h.notesService.exportAllNotesMarkdown([]);
      assert.equal(personalExport.exportedCount, 1);
      assert.equal(personalExport.syncedFileCount, 0);

      // Mixed export syncs missing localMdFilename back into Zustand store and reports exact counts.
      const unfiledKey = '4'.repeat(64);
      const unfiledReady = makeSampleNote({
        id: unfiledKey,
        episodeKey: unfiledKey,
        podcastTitle: 'Mixed Show',
        episodeTitle: 'Mixed Ep',
        publishedAt: Date.UTC(2026, 6, 4),
        localMdFilename: undefined,
      });
      h.notesService.usePineNotesStore.setState({
        notes: [unfiledReady],
        notesByKey: { [unfiledKey]: unfiledReady },
      });
      const mixedExport = await h.notesService.exportAllNotesMarkdown([unfiledReady]);
      assert.equal(mixedExport.exportedCount, 2);
      assert.equal(mixedExport.syncedFileCount, 1);
      assert.ok(h.notesService.usePineNotesStore.getState().notesByKey[unfiledKey].localMdFilename);
    } finally {
      h.cleanup();
    }
  });

  it('exportAudioClipMp3 records paid MP3 clip charges for Credits & Spending', async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(new Uint8Array([0x49, 0x44, 0x33, 0x03]), {
        status: 200,
        headers: {
          'content-type': 'audio/mpeg',
          'x-pine-balance-micros': '4997500',
        },
      })) as typeof fetch;

    try {
      h.notesService.usePineNotesStore.setState({
        initialized: true,
        wallet: {
          ...EMPTY_NOTES_WALLET,
          creditKey: VALID_KEY,
          balanceMicros: 5_000_000,
          balanceUsd: 5,
        },
      });

      const note = makeSampleNote({
        podcastTitle: 'Clip Show',
        episodeTitle: 'Clip Episode',
        mediaUrl: 'https://cdn.example.com/clip-ep.mp3',
        durationSec: 1800,
      });
      const res = await h.notesService.exportAudioClipMp3(note, {
        title: 'Key Quote',
        startSec: 10,
        endSec: 40,
      });
      assert.equal(res.method, 'mp3_share');

      // Allow fire-and-forget SQLite writeChain call to settle
      await new Promise((r) => setTimeout(r, 20));
      const charges = await h.notesStorage.NotesStorage.loadExtraSpendingCharges();
      assert.equal(charges.length, 1);
      assert.ok(charges[0].id.startsWith('clip:'));
      assert.equal(charges[0].title, 'Audio Clip: Key Quote');
      assert.equal(charges[0].showTitle, 'Clip Show');
      assert.equal(charges[0].costMicros, 2_500);
    } finally {
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it('mergePersonalSearchHits preserves My Notes hits alongside AI reranked hits without duplicates', () => {
    const h = createNotesRuntimeHarness();
    try {
      const spruceA = makeSampleNote({ id: 'a', episodeKey: 'a' });
      const personalA = makeSampleNote({ id: 'a', episodeKey: 'a' });
      const personalB = makeSampleNote({ id: 'b', episodeKey: 'b' });

      const aiHits = [
        { note: spruceA, score: 10, matchReason: 'AI match', source: 'ai_rerank' as const },
      ];
      const personalHits = [
        { note: personalA, score: 1, matchReason: 'Matched in My Notes', source: 'local' as const },
        { note: personalB, score: 1, matchReason: 'Matched in My Notes', source: 'local' as const },
      ];

      const merged = h.mergePersonalSearchHits(aiHits, personalHits);
      assert.deepEqual(
        merged.map((hit) => hit.note.episodeKey),
        ['a', 'b']
      );
      assert.equal(merged[0].source, 'ai_rerank');
      assert.equal(merged[1].matchReason, 'Matched in My Notes');

      // Even when AI search returns 0 Spruce hits, personal-only hits remain visible.
      const onlyPersonal = h.mergePersonalSearchHits([], [personalHits[1]]);
      assert.deepEqual(
        onlyPersonal.map((hit) => hit.note.episodeKey),
        ['b']
      );
    } finally {
      h.cleanup();
    }
  });

  it('Battery audit: nextNotesJobPollDelayMs steps through 3s -> 5s -> 10s -> 20s -> 30s', () => {
    assert.deepEqual([...NOTES_JOB_POLL_BACKOFF_MS], [3_000, 5_000, 10_000, 20_000, 30_000]);
    assert.equal(nextNotesJobPollDelayMs(0), 3_000);
    assert.equal(nextNotesJobPollDelayMs(1), 5_000);
    assert.equal(nextNotesJobPollDelayMs(2), 10_000);
    assert.equal(nextNotesJobPollDelayMs(3), 20_000);
    assert.equal(nextNotesJobPollDelayMs(4), 30_000);
    assert.equal(nextNotesJobPollDelayMs(99), 30_000);
    assert.equal(nextNotesJobPollDelayMs(-5), 3_000);
  });

  it('Battery audit: notesStorage sets PRAGMA synchronous = NORMAL and caches pending-topup hint', async () => {
    const h = createNotesRuntimeHarness();
    try {
      await h.notesStorage.NotesStorage.loadAllNotes();
      assert.ok(
        h.execStatements.some(
          (sql) =>
            sql.includes('PRAGMA journal_mode = WAL;') &&
            sql.includes('PRAGMA synchronous = NORMAL;')
        ),
        'notesStorage should configure WAL with synchronous = NORMAL'
      );

      assert.equal(h.notesStorage.NotesStorage.hasPendingTopupsHint(), null);
      const empty = await h.notesStorage.NotesStorage.loadPendingTopups();
      assert.equal(empty.length, 0);
      assert.equal(h.notesStorage.NotesStorage.hasPendingTopupsHint(), false);

      await h.notesStorage.NotesStorage.upsertPendingTopup({
        invoiceId: 'inv_1',
        amountUsd: 5,
        amountSats: 5000,
        bolt11: 'lnbc1test',
        checkoutLink: null,
        expiresAtMs: Date.now() + 60_000,
        createdAt: Date.now(),
      });
      assert.equal(h.notesStorage.NotesStorage.hasPendingTopupsHint(), true);

      await h.notesStorage.NotesStorage.removePendingTopup('inv_1');
      assert.equal(h.notesStorage.NotesStorage.hasPendingTopupsHint(), false);
    } finally {
      h.cleanup();
    }
  });

  it('Battery audit: notesService pauses job polling in background/offline, backs off, and keeps isPollingJobs quiet on silent ticks', async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const activeTimers = new Map<ReturnType<typeof setTimeout>, number>();

    globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
      const handle = origSetTimeout(fn, ms, ...rest);
      activeTimers.set(handle, typeof ms === 'number' ? ms : 0);
      return handle;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((handle: ReturnType<typeof setTimeout>) => {
      activeTimers.delete(handle);
      return origClearTimeout(handle);
    }) as typeof clearTimeout;

    let jobPollFetches = 0;
    let topupFetches = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes('/jobs/')) {
        jobPollFetches += 1;
        return new Response(
          JSON.stringify({
            jobId: 'job_bat_1',
            episodeKey: 'ep_bat_1',
            status: 'processing',
            provider: 'deepgram',
            etaSeconds: 30,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/topup/')) {
        topupFetches += 1;
      }
      return new Response(JSON.stringify({ ok: true, pricing: DEFAULT_NOTES_PRICING }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      const store = h.notesService.usePineNotesStore;
      const inFlightNote = makeSampleNote({
        id: 'ep_bat_1',
        episodeKey: 'ep_bat_1',
        status: 'processing',
        jobId: 'job_bat_1',
        provider: 'deepgram',
        etaSeconds: 30,
      });
      await h.notesStorage.NotesStorage.upsertPendingTopup({
        invoiceId: 'inv_silent_skip',
        creditKey: VALID_KEY,
        amountUsd: 5,
        amountSats: 5000,
        bolt11: 'lnbc1test',
        checkoutLink: null,
        expiresAtMs: Date.now() + 60_000,
        createdAt: Date.now(),
      });
      store.setState({
        initialized: true,
        notes: [inFlightNote],
        notesByKey: { [inFlightNote.episodeKey]: inFlightNote },
        wallet: {
          ...EMPTY_NOTES_WALLET,
          creditKey: VALID_KEY,
          balanceMicros: 500_000,
          balanceUsd: 0.5,
        },
      });

      const isPollingTransitions: boolean[] = [];
      const unsub = store.subscribe((state) => {
        isPollingTransitions.push(Boolean(state.isPollingJobs));
      });

      // Silent foreground polls must NOT flip isPollingJobs or trigger top-up reconciliation,
      // and must back off on unchanged job progress (5s -> 10s -> 20s -> 30s).
      const pollBackoffDelays: number[] = [];
      for (let i = 0; i < 4; i++) {
        await store.getState().pollPendingJobs({ silent: true });
        const delays = Array.from(activeTimers.values());
        assert.equal(delays.length, 1, 'exactly one pending job poll timer should be active');
        pollBackoffDelays.push(delays[0]);
      }
      assert.equal(jobPollFetches, 4);
      assert.equal(topupFetches, 0, 'silent job poll must not unconditionally reconcile topups');
      assert.ok(
        isPollingTransitions.every((v) => v === false),
        'silent job polls must never flip isPollingJobs true'
      );
      assert.deepEqual(pollBackoffDelays, [5_000, 10_000, 20_000, 30_000]);

      // Backgrounding pauses timer and blocks silent polling with 0 HTTP calls
      h.appState.currentState = 'background';
      store.getState().pauseJobPolling();
      assert.equal(activeTimers.size, 0, 'pauseJobPolling must cancel pending timer');
      await store.getState().pollPendingJobs({ silent: true });
      assert.equal(jobPollFetches, 4, 'background silent poll must make zero HTTP requests');
      assert.equal(activeTimers.size, 0, 'background must not schedule poll timers');

      // Offline active state also blocks silent polling
      h.appState.currentState = 'active';
      h.pineStoreState.networkBlockKind = 'offline';
      await store.getState().pollPendingJobs({ silent: true });
      assert.equal(jobPollFetches, 4, 'offline silent poll must make zero HTTP requests');
      assert.equal(activeTimers.size, 0, 'offline must not schedule poll timers');

      unsub();
      store.getState().pauseJobPolling();
    } finally {
      for (const handle of activeTimers.keys()) origClearTimeout(handle);
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });
});

describe('The wallet epoch drops answers that outlive a key change', () => {
  it('is current until the next key change, and never again', () => {
    const counter = createEpochCounter();
    const epoch = counter.current();
    assert.equal(counter.isCurrent(epoch), true);
    counter.advance();
    assert.equal(counter.isCurrent(epoch), false);
    assert.equal(counter.isCurrent(counter.current()), true);
    counter.advance();
    assert.equal(counter.isCurrent(epoch), false);
  });

  it('bills a confirmed prompt to the wallet it opened under, and drops it after a key change', () => {
    const counter = createEpochCounter();
    const runs: number[] = [];
    let confirm: () => void = () => {};
    const open = () =>
      confirmForWallet(counter, (onConfirm) => (confirm = onConfirm), (epoch) => runs.push(epoch));

    open();
    const opened = counter.current();
    confirm();
    assert.deepEqual(runs, [opened]);

    // The key changes while the prompt is open: Archive confirms nothing for the new wallet.
    open();
    counter.advance();
    confirm();
    assert.deepEqual(runs, [opened]);

    // A prompt opened after the change runs for the new wallet.
    open();
    confirm();
    assert.deepEqual(runs, [opened, counter.current()]);
  });

  it("stops a bulk archive run at a key change, so the new key is never billed for it", async () => {
    const counter = createEpochCounter();
    const epoch = counter.current();
    const sent: number[] = [];
    const result = await archiveEachInTurn(
      [1, 2, 3],
      async (episode) => {
        sent.push(episode);
        if (episode === 1) counter.advance();
        return { episode };
      },
      { isCurrent: () => counter.isCurrent(epoch), isOutOfCredits: () => false }
    );
    assert.deepEqual(sent, [1]);
    assert.deepEqual(result, { done: 1, outOfCredits: false, stopped: true });
  });

  it('stops a bulk archive run when credits run out, and skips other failures', async () => {
    const outOfCredits = new Error('credits');
    const sent: number[] = [];
    const result = await archiveEachInTurn(
      [1, 2, 3, 4],
      async (episode) => {
        sent.push(episode);
        if (episode === 2) throw new Error('offline');
        if (episode === 3) throw outOfCredits;
        return episode === 1 ? { episode } : null;
      },
      { isCurrent: () => true, isOutOfCredits: (err) => err === outOfCredits }
    );
    assert.deepEqual(sent, [1, 2, 3]);
    assert.deepEqual(result, { done: 1, outOfCredits: true, stopped: false });
  });
});

describe('A recovery key change leaves nothing of the old Archive behind', () => {
  const KEY_A = `pine_${'a'.repeat(64)}`;
  const KEY_B = `pine_${'b'.repeat(64)}`;
  const EP_A = 'c'.repeat(64);
  const EP_B = 'd'.repeat(64);
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const listOf = (episodeKey: string) => ({
    configured: true,
    items: [{ episodeKey, sizeBytes: 1_000, monthlyCostMicros: 1, inGrace: false }],
  });
  const settle = async (isBusy: () => boolean) => {
    for (let i = 0; i < 100 && isBusy(); i += 1) await new Promise((r) => setTimeout(r, 5));
  };

  function withWallet(h: ReturnType<typeof createNotesRuntimeHarness>, creditKey: string) {
    const store = h.notesService.usePineNotesStore;
    store.setState({
      initialized: true,
      wallet: { ...EMPTY_NOTES_WALLET, pricing: DEFAULT_NOTES_PRICING, creditKey },
    });
    return {
      store,
      switchTo: (key: string) => store.setState({ wallet: { ...store.getState().wallet, creditKey: key } }),
    };
  }

  it("opens a cached Archive list only under its own key, and tags an earlier build's list", async () => {
    const row = { episodeKey: EP_A, bytes: 1_000, archivedAtMs: 1, monthlyCostMicros: 1, isShared: false, status: 'active' };
    /** A launch under key A, with the Archive list cache a past session left. */
    const launchWith = async (writeCache: (h: ReturnType<typeof createNotesRuntimeHarness>) => Promise<void>) => {
      const h = createNotesRuntimeHarness();
      await h.notesStorage.savePersistedCreditKey(KEY_A);
      await h.notesStorage.NotesStorage.loadArchivedEpisodes();
      await writeCache(h);
      await h.notesService.usePineNotesStore.getState().initializeNotes();
      return h;
    };
    const origFetch = globalThis.fetch;
    // The server is out of reach: the Archive shows the cached list alone.
    globalThis.fetch = (async () => new Response('{}', { status: 503 })) as typeof fetch;
    try {
      const legacy = await launchWith(async (h) => h.writeKv('pine_notes_archive_cache_v1', JSON.stringify([row])));
      // An earlier build's list (no tag) opens under the loaded key, and is saved tagged.
      try {
        assert.deepEqual(legacy.notesService.usePineNotesStore.getState().archivedEpisodes.map((it) => it.episodeKey), [EP_A]);
        await settle(() => legacy.notesService.usePineNotesStore.getState().isRefreshingArchive);
        const stored = await legacy.notesStorage.NotesStorage.loadArchivedEpisodes();
        assert.deepEqual([stored.wallet, stored.items.length], [archiveWalletTag(KEY_A), 1]);
      } finally {
        legacy.cleanup();
      }
      // A restore of B whose key save failed left B's list: the relaunch under A shows none.
      const foreign = await launchWith((h) => h.notesStorage.NotesStorage.saveArchivedEpisodes([row], archiveWalletTag(KEY_B)));
      try {
        assert.deepEqual(foreign.notesService.usePineNotesStore.getState().archivedEpisodes, []);
      } finally {
        foreign.cleanup();
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('buys one copy when a listing answer changes the key while the first upload runs (ADR-047, review: Astra F3)', async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    const listed = h.loadModule('src/engine/discovery/listedFeeds.ts') as { setListedFeedAddresses: (a: string[]) => void };
    const feedUrl = 'https://rss2.flightcast.com/xmsftuzjjykcmqwolaqn6mdn';
    try {
      const { store } = withWallet(h, KEY_A);
      store.setState({ wallet: { ...store.getState().wallet, balanceMicros: 5_000_000, balanceUsd: 5 } });
      const uploads: unknown[] = [];
      let answerUpload: ((res: Response) => void) | null = null;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/archive/store')) {
          uploads.push(JSON.parse(String(init?.body)));
          return new Promise<Response>((resolve) => (answerUpload = resolve));
        }
        return json(listOf(EP_B));
      }) as typeof fetch;
      const input = {
        podcastTitle: 'Show',
        episodeTitle: 'Episode',
        feedUrl,
        episodeGuid: 'episode-1',
        mediaUrl: 'https://cdn.example.com/episode-1.mp3',
      };
      // Private by shape: keyed by its source hash.
      const first = store.getState().archiveEpisodeNow(input);
      await settle(() => answerUpload === null);
      // The listing answer arrives: the same episode now has its feed key.
      listed.setListedFeedAddresses([feedUrl]);
      const second = await Promise.race([
        store.getState().archiveEpisodeNow(input),
        new Promise((resolve) => setTimeout(() => resolve('still uploading'), 1_000)),
      ]);
      assert.equal(second, null);
      assert.equal(uploads.length, 1, 'the second ask is held by the first, whatever its key');
      answerUpload!(json({ item: { sizeBytes: 1_000, monthlyCostMicros: 1, inGrace: false }, balanceMicros: 4_000_000 }));
      await first;
      await settle(() => store.getState().isRefreshingArchive);
    } finally {
      listed.setListedFeedAddresses([]);
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it("lands no save of the old wallet while a restored key is being saved", async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    const storage = h.notesStorage.NotesStorage;
    const origSave = storage.saveWalletState;
    try {
      const { store } = withWallet(h, KEY_A);
      store.setState({ wallet: { ...store.getState().wallet, balanceMicros: 5_000_000, balanceUsd: 5 } });
      const saves: (string | null)[] = [];
      let finishSaveOfB: () => void = () => {};
      storage.saveWalletState = async (wallet: NotesWalletState) => {
        saves.push(wallet.creditKey);
        if (wallet.creditKey === KEY_B) await new Promise<void>((resolve) => (finishSaveOfB = resolve));
      };
      let answerUpload: ((res: Response) => void) | null = null;
      globalThis.fetch = (async (url: string) => {
        if (String(url).endsWith('/archive/store')) return new Promise<Response>((resolve) => (answerUpload = resolve));
        if (String(url).endsWith('/wallet/balance')) {
          return json({ balanceMicros: 9_000_000, balanceUsd: 9, pricing: DEFAULT_NOTES_PRICING });
        }
        return json(listOf(EP_B));
      }) as typeof fetch;
      // An Archive upload for A is on its way when B is restored.
      const upload = store.getState().archiveEpisodeNow({
        podcastTitle: 'Show',
        episodeTitle: 'Episode',
        feedUrl: 'https://feeds.example.com/show.xml',
        episodeGuid: 'episode-1',
        mediaUrl: 'https://cdn.example.com/episode-1.mp3',
      });
      await settle(() => answerUpload === null);
      const restore = store.getState().restoreCreditKey(KEY_B);
      await settle(() => !saves.includes(KEY_B));
      // B is being saved, and memory still says A: the upload's balance and a balance
      // refresh for A both arrive now. Neither may save A after B.
      answerUpload!(json({ item: { sizeBytes: 1_000, monthlyCostMicros: 1, inGrace: false }, balanceMicros: 4_000_000 }));
      await upload;
      await store.getState().refreshWalletBalance();
      finishSaveOfB();
      await restore;
      assert.deepEqual(saves, [KEY_B]);
      assert.equal(store.getState().wallet.creditKey, KEY_B);
      await settle(() => store.getState().isRefreshingArchive);
    } finally {
      storage.saveWalletState = origSave;
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it('leaves the stored Archive list as it is while no key could be read at launch', async () => {
    const CACHE = 'pine_notes_archive_cache_v1';
    const row = { episodeKey: EP_A, bytes: 1_000, archivedAtMs: 1, monthlyCostMicros: 1, isShared: false, status: 'active' };
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response('{}', { status: 503 })) as typeof fetch;
    const launch = async (key: string | null, cache: string) => {
      const h = createNotesRuntimeHarness();
      if (key) await h.notesStorage.savePersistedCreditKey(key);
      await h.notesStorage.NotesStorage.loadArchivedEpisodes();
      h.writeKv(CACHE, cache);
      await h.notesService.usePineNotesStore.getState().initializeNotes();
      await settle(() => h.notesService.usePineNotesStore.getState().isRefreshingArchive);
      return h;
    };
    try {
      // An iOS launch before the first unlock reads no key: the Archive shows nothing, and
      // the list on disk (private feeds and all) is kept byte for byte.
      for (const cache of [JSON.stringify({ wallet: archiveWalletTag(KEY_A), items: [row] }), JSON.stringify([row])]) {
        const locked = await launch(null, cache);
        let kept: string | null;
        try {
          assert.deepEqual(locked.notesService.usePineNotesStore.getState().archivedEpisodes, []);
          kept = locked.readKv(CACHE);
          assert.equal(kept, cache);
        } finally {
          locked.cleanup();
        }
        // The next launch reads the key, and the list is there.
        const unlocked = await launch(KEY_A, kept!);
        try {
          assert.deepEqual(unlocked.notesService.usePineNotesStore.getState().archivedEpisodes.map((it) => it.episodeKey), [EP_A]);
        } finally {
          unlocked.cleanup();
        }
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("puts a device backup's key in use only once it is saved, also offline", async () => {
    const balance = json({ balanceMicros: 5_000_000, balanceUsd: 5, pricing: DEFAULT_NOTES_PRICING });
    const offline = async () => {
      throw new TypeError('Network request failed');
    };
    const cases = [
      { label: 'server knew it, save failed', fetch: async () => balance.clone(), saveFails: true, outcome: 'not_saved' },
      { label: 'offline, save failed', fetch: offline, saveFails: true, outcome: 'not_saved' },
      { label: 'offline, saved', fetch: offline, saveFails: false, outcome: 'unverified' },
      { label: 'server knew it, saved', fetch: async () => balance.clone(), saveFails: false, outcome: 'verified' },
    ];
    for (const c of cases) {
      const h = createNotesRuntimeHarness();
      const origFetch = globalThis.fetch;
      const storage = h.notesStorage.NotesStorage;
      const origSave = storage.saveWalletState;
      try {
        const { store } = withWallet(h, KEY_A);
        await h.notesStorage.savePersistedCreditKey(KEY_A);
        const epoch = h.walletEpoch.current();
        globalThis.fetch = c.fetch as unknown as typeof fetch;
        if (c.saveFails) {
          storage.saveWalletState = async () => {
            throw new Error('disk full');
          };
        }
        assert.equal(await store.getState().adoptBackupCreditKey(KEY_B), c.outcome, c.label);
        const adopted = !c.saveFails;
        // What memory shows is what the next launch loads; A's progress goes only with A.
        assert.equal(store.getState().wallet.creditKey, adopted ? KEY_B : KEY_A, c.label);
        assert.equal(await h.notesStorage.loadPersistedCreditKey(), adopted ? KEY_B : KEY_A, c.label);
        assert.equal(h.walletEpoch.current() !== epoch, adopted, c.label);
        assert.equal(h.pineStoreState.archiveProgressClears, adopted ? 1 : 0, c.label);
        await settle(() => store.getState().isRefreshingArchive);
      } finally {
        storage.saveWalletState = origSave;
        globalThis.fetch = origFetch;
        h.cleanup();
      }
    }
  });

  it('adopts an offline backup key on a new device once Notes has loaded, not superseded by the load', async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    try {
      const store = h.notesService.usePineNotesStore;
      let failB: (() => void) | null = null;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/wallet/balance') && JSON.stringify(init?.headers ?? {}).includes(KEY_B)) {
          return new Promise<Response>((_, reject) => (failB = () => reject(new TypeError('Network request failed'))));
        }
        throw new TypeError('Network request failed');
      }) as typeof fetch;
      // A new phone, offline: Notes is still loading when the backup restore starts.
      const loading = store.getState().initializeNotes();
      const adopt = store.getState().adoptBackupCreditKey(KEY_B);
      await loading;
      await settle(() => failB === null);
      assert.equal(store.getState().initialized, true);
      failB!();
      assert.equal(await adopt, 'unverified');
      assert.equal(store.getState().wallet.creditKey, KEY_B);
      assert.equal(await h.notesStorage.loadPersistedCreditKey(), KEY_B);
      await settle(() => store.getState().isRefreshingArchive);
    } finally {
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it("never puts an offline backup key over one the listener restored while it waited", async () => {
    const KEY_C = `pine_${'e'.repeat(64)}`;
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    try {
      const { store } = withWallet(h, KEY_A);
      await h.notesStorage.savePersistedCreditKey(KEY_A);
      let failB: (() => void) | null = null;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        const sentFor = JSON.stringify(init?.headers ?? {});
        if (String(url).endsWith('/wallet/balance') && sentFor.includes(KEY_B)) {
          // B's check stalls until its timeout: offline.
          return new Promise<Response>((_, reject) => (failB = () => reject(new TypeError('Network request failed'))));
        }
        if (String(url).endsWith('/wallet/balance')) {
          return json({ balanceMicros: 9_000_000, balanceUsd: 9, pricing: DEFAULT_NOTES_PRICING });
        }
        return json(listOf(EP_B));
      }) as typeof fetch;
      // The cloud restore may replace A (its live balance was 0), not any other key.
      const adopt = store.getState().adoptBackupCreditKey(KEY_B, (nowKey) => nowKey === KEY_A);
      await settle(() => failB === null);
      // Meanwhile the listener restores funded key C by hand; it waits for B's check.
      const restoreC = store.getState().restoreCreditKey(KEY_C);
      failB!();
      await restoreC;
      assert.equal(await adopt, 'superseded');
      assert.equal(store.getState().wallet.creditKey, KEY_C);
      assert.equal(await h.notesStorage.loadPersistedCreditKey(), KEY_C);
      // A's progress went with A, once; C's stays.
      assert.equal(h.pineStoreState.archiveProgressClears, 1);
      await settle(() => store.getState().isRefreshingArchive);
    } finally {
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it('keeps the old key, and its Archive, when the restored key cannot be saved', async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    const storage = h.notesStorage.NotesStorage;
    const origSave = storage.saveWalletState;
    try {
      const { store } = withWallet(h, KEY_A);
      const epoch = h.walletEpoch.current();
      globalThis.fetch = (async () =>
        json({ balanceMicros: 5_000_000, balanceUsd: 5, pricing: DEFAULT_NOTES_PRICING })) as typeof fetch;
      storage.saveWalletState = async () => {
        throw new Error('disk full');
      };
      await assert.rejects(store.getState().restoreCreditKey(KEY_B), {
        name: 'WalletSaveError',
        message: "Couldn't save the recovery key on this device. Please try again.",
      });
      // Nothing in memory moved to B: no key-change hooks ran, so the next launch (which loads
      // A) finds A's Archive and progress where they were.
      assert.equal(store.getState().wallet.creditKey, KEY_A);
      assert.equal(h.walletEpoch.current(), epoch);
    } finally {
      storage.saveWalletState = origSave;
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it('drops a link that arrives after the key was replaced', async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    try {
      const { store, switchTo } = withWallet(h, KEY_A);
      store.setState({
        archivedEpisodes: [
          { episodeKey: EP_A, bytes: 1_000, archivedAtMs: 1, monthlyCostMicros: 1, isShared: false, status: 'active' },
        ],
      });
      globalThis.fetch = (async (url: string) => {
        if (String(url).endsWith('/archive/download-url')) {
          switchTo(KEY_B);
          return json({ url: 'https://store.example.com/a?sig=1', expiresInSec: 900 });
        }
        return json(listOf(EP_B));
      }) as typeof fetch;
      assert.deepEqual(await store.getState().getArchivedMediaUrl(EP_A), { kind: 'stale' });
      await settle(() => store.getState().isRefreshingArchive);
    } finally {
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it('drops a refusal for payment that arrives after the key was replaced', async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    try {
      const { store, switchTo } = withWallet(h, KEY_A);
      store.setState({
        archivedEpisodes: [
          { episodeKey: EP_A, bytes: 1_000, archivedAtMs: 1, monthlyCostMicros: 1, isShared: false, status: 'grace' },
        ],
      });
      globalThis.fetch = (async (url: string) => {
        if (String(url).endsWith('/archive/download-url')) {
          switchTo(KEY_B);
          return new Response(JSON.stringify({ error: 'ARCHIVE_PAYMENT_DUE' }), {
            status: 402,
            headers: { 'content-type': 'application/json' },
          });
        }
        return json(listOf(EP_B));
      }) as typeof fetch;
      assert.deepEqual(await store.getState().getArchivedMediaUrl(EP_A), { kind: 'stale' });
      await settle(() => store.getState().isRefreshingArchive);
      assert.equal(store.getState().lastError, null);
    } finally {
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it("never removes a copy from the new key's list, nor sends a delete asked for under the old key", async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    try {
      const { store, switchTo } = withWallet(h, KEY_A);
      const oldEpoch = h.walletEpoch.current();
      const removes: string[] = [];
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/archive/remove')) {
          removes.push(JSON.stringify(init?.headers ?? {}).includes(KEY_A) ? 'A' : 'B');
          switchTo(KEY_B);
          await settle(() => store.getState().isRefreshingArchive);
          return json({ ok: true });
        }
        // Episode keys are the same in every Archive: B holds the same copy.
        return json(listOf(EP_A));
      }) as typeof fetch;
      assert.equal(await store.getState().removeArchivedEpisode(EP_A), false);
      assert.deepEqual(store.getState().archivedEpisodes.map((it) => it.episodeKey), [EP_A]);
      // A second delete confirmed under the old key is never sent to the new one.
      assert.equal(await store.getState().removeArchivedEpisode(EP_A, oldEpoch), false);
      assert.deepEqual(removes, ['A']);
    } finally {
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it("never shows A's list under B, however A's answer and B's key change interleave", async () => {
    const origFetch = globalThis.fetch;
    try {
      for (let turns = 0; turns <= 24; turns += 1) {
        const h = createNotesRuntimeHarness();
        try {
          const { store, switchTo } = withWallet(h, KEY_A);
          let leaked = false;
          const unsubscribe = store.subscribe(() => {
            const s = store.getState();
            if (s.wallet.creditKey === KEY_B && s.archivedEpisodes.some((it) => it.episodeKey === EP_A)) leaked = true;
          });
          globalThis.fetch = (async (_url: string, init?: RequestInit) => {
            if (!JSON.stringify(init?.headers ?? {}).includes(KEY_A)) return json(listOf(EP_B));
            // B's key change lands `turns` microtasks after A's answer is ready.
            let later = Promise.resolve();
            for (let i = 0; i < turns; i += 1) later = later.then(() => {});
            void later.then(() => switchTo(KEY_B));
            return json(listOf(EP_A));
          }) as typeof fetch;
          await store.getState().refreshArchiveList();
          // Until B is current and its own list has loaded: nothing of this run outlives it.
          await settle(() => store.getState().wallet.creditKey !== KEY_B || store.getState().isRefreshingArchive);
          unsubscribe();
          assert.equal(leaked, false, `A's list shown under B (B's change ${turns} turns after A's answer)`);
        } finally {
          h.cleanup();
        }
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('never lets a list asked for before a delete bring the copy back, and refreshes once more', async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    try {
      const { store } = withWallet(h, KEY_A);
      const listOfKeys = (...keys: string[]) => ({
        configured: true,
        items: keys.map((episodeKey) => ({ episodeKey, sizeBytes: 1_000, monthlyCostMicros: 1, inGrace: false })),
      });
      let releaseFirst: (res: Response) => void = () => {};
      let lists = 0;
      globalThis.fetch = ((url: string) => {
        if (!String(url).endsWith('/archive/list')) return Promise.resolve(json({ ok: true }));
        lists += 1;
        if (lists === 1) return new Promise<Response>((resolve) => (releaseFirst = resolve));
        return Promise.resolve(json(listOfKeys(EP_B)));
      }) as typeof fetch;
      const first = store.getState().refreshArchiveList();
      assert.equal(await store.getState().removeArchivedEpisode(EP_A), true);
      let cameBack = false;
      const unsubscribe = store.subscribe(() => {
        if (store.getState().archivedEpisodes.some((it) => it.episodeKey === EP_A)) cameBack = true;
      });
      // More asks while the first runs: one follow-up for all of them.
      void store.getState().refreshArchiveList();
      void store.getState().refreshArchiveList();
      releaseFirst(json(listOfKeys(EP_A, EP_B)));
      await first;
      unsubscribe();
      assert.equal(cameBack, false);
      assert.equal(lists, 2);
      assert.deepEqual(store.getState().archivedEpisodes.map((it) => it.episodeKey), [EP_B]);
      assert.equal(store.getState().isRefreshingArchive, false);
    } finally {
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it('runs one more refresh for asks made while one ran', async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    try {
      const { store } = withWallet(h, KEY_A);
      let releaseFirst: (res: Response) => void = () => {};
      let lists = 0;
      globalThis.fetch = ((url: string) => {
        if (!String(url).endsWith('/archive/list')) return Promise.resolve(json({ ok: true }));
        lists += 1;
        if (lists === 1) return new Promise<Response>((resolve) => (releaseFirst = resolve));
        return Promise.resolve(json(listOf(EP_B)));
      }) as typeof fetch;
      const first = store.getState().refreshArchiveList();
      void store.getState().refreshArchiveList();
      void store.getState().refreshArchiveList();
      releaseFirst(json(listOf(EP_A)));
      await first;
      assert.equal(lists, 2);
      assert.deepEqual(store.getState().archivedEpisodes.map((it) => it.episodeKey), [EP_B]);
    } finally {
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it('drops an old answer even when the key it was for is back (A, B, A)', async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    try {
      const { store, switchTo } = withWallet(h, KEY_A);
      let releaseFirst: (res: Response) => void = () => {};
      let held = false;
      globalThis.fetch = ((_url: string, init?: RequestInit) => {
        const forA = JSON.stringify(init?.headers ?? {}).includes(KEY_A);
        if (forA && !held) {
          held = true;
          return new Promise<Response>((resolve) => (releaseFirst = resolve));
        }
        return Promise.resolve(json(listOf(forA ? EP_A : EP_B)));
      }) as typeof fetch;
      const first = store.getState().refreshArchiveList();
      switchTo(KEY_B);
      switchTo(KEY_A);
      await settle(() => store.getState().isRefreshingArchive);
      assert.deepEqual(store.getState().archivedEpisodes.map((it) => it.episodeKey), [EP_A]);
      releaseFirst(json(listOf('f'.repeat(64))));
      await first;
      assert.deepEqual(store.getState().archivedEpisodes.map((it) => it.episodeKey), [EP_A]);
    } finally {
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it("clears the old list at once, never applies the old key's answer, and loads the new key's", async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    try {
      const { store, switchTo } = withWallet(h, KEY_A);
      const listedFor: string[] = [];
      globalThis.fetch = (async (_url: string, init?: RequestInit) => {
        const auth = JSON.stringify(init?.headers ?? {});
        if (auth.includes(KEY_A)) {
          listedFor.push('A');
          switchTo(KEY_B);
          assert.deepEqual(store.getState().archivedEpisodes, []);
          return json(listOf(EP_A));
        }
        listedFor.push('B');
        return json(listOf(EP_B));
      }) as typeof fetch;
      await store.getState().refreshArchiveList();
      await settle(() => store.getState().isRefreshingArchive);
      assert.deepEqual(listedFor, ['A', 'B']);
      assert.deepEqual(store.getState().archivedEpisodes.map((it) => it.episodeKey), [EP_B]);
    } finally {
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });
});

describe('1.0.3 review: Smart Skip ad times keep the server-measured length of their own cut (Astra F2, F4, F8; Neon F1; Carbon F1, F2; GLM F1; DeepSeek F1)', () => {
  const AD = { startSec: 120, endSec: 165, sponsor: 'AcmeVPN', confidence: 0.95 };
  type AdState = {
    notesByKey: Record<string, EpisodeNote>;
    adSegmentsByKey: Record<string, NoteAdSegment[]>;
    adDurationSecByKey: Record<string, number>;
    ensureAdTimestampsForEpisode: (input: Record<string, unknown>) => Promise<NoteAdSegment[]>;
  };
  const adState = (h: NotesRuntimeHarness) =>
    h.notesService.usePineNotesStore.getState() as unknown as AdState;

  /** `fetch` answering every request with `body`, as JSON. */
  function answering(body: (url: string) => unknown): () => void {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      return new Response(JSON.stringify(body(url)), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    return () => {
      globalThis.fetch = origFetch;
    };
  }

  /** A note whose job the server finishes on a cut of `serverNote`'s length; the feed says 3,600 s. */
  async function finishJob(h: NotesRuntimeHarness, serverNote: Record<string, unknown>): Promise<string> {
    const note = makeSampleNote({ status: 'processing', jobId: 'job_len', durationSec: 3600, adSegments: [] });
    const restore = answering(() => ({
      jobId: 'job_len',
      episodeKey: note.episodeKey,
      status: 'ready',
      note: { episodeKey: note.episodeKey, summary: 'S', transcript: [], adSegments: [AD], ...serverNote },
    }));
    try {
      const store = h.notesService.usePineNotesStore;
      store.setState({
        initialized: true,
        notes: [note],
        notesByKey: { [note.episodeKey]: note },
        wallet: { ...EMPTY_NOTES_WALLET, creditKey: SAMPLE_CREDIT_KEY, balanceMicros: 500_000, balanceUsd: 0.5 },
      });
      await store.getState().pollPendingJobs();
      store.getState().pauseJobPolling();
    } finally {
      restore();
    }
    return note.episodeKey;
  }

  it("keeps the server's measured length with a finished note's ad times, never the feed's, across a restart", async () => {
    const h = createNotesRuntimeHarness();
    try {
      const key = await finishJob(h, { durationSec: 3646, measuredDurationSec: 3645.2 });
      assert.equal(adState(h).notesByKey[key]?.measuredDurationSec, 3645.2);
      assert.equal(adState(h).adDurationSecByKey[key], 3645.2);

      const next = h.relaunch();
      await next.notesService.usePineNotesStore.getState().initializeNotes();
      const after = next.notesService.usePineNotesStore.getState() as unknown as AdState;
      assert.equal(after.notesByKey[key]?.measuredDurationSec, 3645.2);
      assert.equal(after.adDurationSecByKey[key], 3645.2);
    } finally {
      h.cleanup();
    }
  });

  it('keeps no length for a note the server did not measure, so its ads stay manual', async () => {
    const h = createNotesRuntimeHarness();
    try {
      const key = await finishJob(h, { durationSec: 3646 });
      assert.equal(adState(h).notesByKey[key]?.measuredDurationSec, undefined);
      assert.equal(adState(h).adDurationSecByKey[key], undefined);
    } finally {
      h.cleanup();
    }
  });

  it("never pairs a saved note's ad times with another cut's length at startup (F4)", async () => {
    const h = createNotesRuntimeHarness();
    try {
      const note = makeSampleNote({ durationSec: 3540, adSegments: [{ ...AD, source: 'ai' }] });
      await h.notesStorage.NotesStorage.upsertNote(note);
      const storage = h.notesStorage.NotesStorage as unknown as {
        saveCachedAdSegments: (params: Record<string, unknown>) => Promise<void>;
      };
      await storage.saveCachedAdSegments({
        episodeKey: note.episodeKey,
        matchType: 'episodeKey',
        adSegments: [],
        possibleAdSegments: [{ startSec: 400, endSec: 445, confidence: 0.6 }],
        durationSec: 3600,
      });
      await h.notesService.usePineNotesStore.getState().initializeNotes();
      assert.equal(adState(h).adSegmentsByKey[note.episodeKey], undefined);
      assert.equal(adState(h).adDurationSecByKey[note.episodeKey], 3600);
      assert.equal(adState(h).notesByKey[note.episodeKey]?.adSegments?.length, 1);
    } finally {
      h.cleanup();
    }
  });

  it('keeps a possible ad with its note when the app stops before the ad cache is saved (round 2: Astra F3)', async () => {
    const h = createNotesRuntimeHarness();
    try {
      const sponsorRead = [
        { startSec: 200, endSec: 212, text: 'This episode is brought to you by Acme Cloud.' },
        { startSec: 212, endSec: 240, text: 'Use code SPRUCE for 20 percent off at checkout.' },
        { startSec: 246, endSec: 260, text: 'Now back to the show.' },
      ];
      const key = await finishJob(h, {
        measuredDurationSec: 3600,
        adSegments: [],
        possibleAdSegments: [{ startSec: 195, endSec: 255, confidence: 0.6 }],
        transcript: sponsorRead,
      });
      // The note was saved; the separate ad-cache write never happened.
      h.runSql('DELETE FROM ad_timestamps_cache');

      const next = h.relaunch();
      await next.notesService.usePineNotesStore.getState().initializeNotes();
      const after = next.notesService.usePineNotesStore.getState() as unknown as AdState & {
        possibleAdSegmentsByKey: Record<string, NoteAdSegment[]>;
      };
      assert.equal(after.possibleAdSegmentsByKey[key], undefined);
      const note = after.notesByKey[key];
      assert.deepEqual(note?.possibleAdSegments?.map((seg) => [seg.startSec, seg.endSec]), [[195, 255]]);

      // What playback resolves for this note on a file of its measured length.
      const resolved = resolveFallbackEpisodeAdSegments({
        playingDurationSec: 3600,
        clampDurationSec: 3600,
        noteAdSegments: note?.adSegments,
        notePossibleAdSegments: note?.possibleAdSegments,
        noteDurationSec: note?.measuredDurationSec,
        transcript: note?.transcript,
      });
      assert.deepEqual(resolved.autoSkip, []);
      assert.deepEqual(resolved.possible.map((seg) => [seg.startSec, seg.endSec]), [[195, 255]]);
    } finally {
      h.cleanup();
    }
  });

  it("keeps a late ad of the server's cut that the feed's shorter length would cut off (F8)", async () => {
    const h = createNotesRuntimeHarness();
    const restore = answering(() => ({
      hit: true,
      matchType: 'episodeKey',
      durationSec: 3600,
      adSegments: [{ startSec: 3520, endSec: 3550, confidence: 0.95 }],
    }));
    try {
      await h.notesService.usePineNotesStore.getState().initializeNotes();
      const sample = makeSampleNote();
      const found = await adState(h).ensureAdTimestampsForEpisode({
        podcastTitle: sample.podcastTitle,
        episodeTitle: sample.episodeTitle,
        feedUrl: sample.feedUrl,
        episodeGuid: sample.episodeGuid,
        mediaUrl: sample.mediaUrl,
        durationSec: 3500,
      });
      assert.deepEqual(found.map((seg) => [seg.startSec, seg.endSec]), [[3520, 3550]]);
    } finally {
      restore();
      h.cleanup();
    }
  });
});

describe('free ad times for every download: the notes store (phase B)', () => {
  const PARTIAL_AD = { startSec: 120, endSec: 180, confidence: 0.95 };
  const MIDDLE_AD = { startSec: 600, endSec: 660, confidence: 0.95 };
  const LATE_AD = { startSec: 2400, endSec: 2460, confidence: 0.95 };
  type AdTimesState = {
    adSegmentsByKey: Record<string, NoteAdSegment[]>;
    adDurationSecByKey: Record<string, number>;
    ensureAdTimestampsForEpisode: (input: Record<string, unknown>) => Promise<NoteAdSegment[]>;
    askForAdTimes: (input: Record<string, unknown>) => Promise<void>;
    onEpisodeDownloaded: (input: Record<string, unknown>) => Promise<{ queued: boolean }>;
  };
  const state = (h: NotesRuntimeHarness) => h.notesService.usePineNotesStore.getState() as unknown as AdTimesState;
  const sample = makeSampleNote();
  const input = {
    episodeId: 'local_ep_1',
    podcastTitle: sample.podcastTitle,
    episodeTitle: sample.episodeTitle,
    feedUrl: sample.feedUrl,
    episodeGuid: sample.episodeGuid,
    mediaUrl: sample.mediaUrl,
    durationSec: 3600,
  };

  /** `fetch` answering by path; every request is recorded with its body and headers. */
  function serve(answer: (url: string) => { status: number; body: unknown }) {
    const origFetch = globalThis.fetch;
    const seen: { url: string; body: unknown; auth: string | null }[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seen.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null, auth: headers.Authorization ?? null });
      const { status, body } = answer(url);
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    return { seen, restore: () => (globalThis.fetch = origFetch) };
  }

  it('keeps a partial in memory only; the final replaces it and is saved', async () => {
    const h = createNotesRuntimeHarness();
    let final = false;
    let partialAds = [PARTIAL_AD];
    const server = serve(() => ({
      status: 200,
      body: final
        ? { hit: true, matchType: 'episodeKey', durationSec: 3600, adSegments: [PARTIAL_AD, LATE_AD] }
        : { hit: true, matchType: 'episodeKey', durationSec: 3600, partial: true, status: 'pending', adSegments: partialAds },
    }));
    try {
      await h.notesService.usePineNotesStore.getState().initializeNotes();
      await state(h).ensureAdTimestampsForEpisode(input);
      assert.deepEqual(state(h).adSegmentsByKey[sample.episodeKey]?.map((a) => a.startSec), [120]);
      assert.equal(state(h).adDurationSecByKey[sample.episodeKey], 3600);
      const afterPartial = h.relaunch();
      await afterPartial.notesService.usePineNotesStore.getState().initializeNotes();
      const reloaded = afterPartial.notesService.usePineNotesStore.getState() as unknown as AdTimesState;
      assert.equal(reloaded.adSegmentsByKey[sample.episodeKey], undefined);

      // A newer partial replaces the one held in memory.
      partialAds = [PARTIAL_AD, MIDDLE_AD];
      await state(h).ensureAdTimestampsForEpisode(input);
      assert.deepEqual(state(h).adSegmentsByKey[sample.episodeKey]?.map((a) => a.startSec), [120, 600]);

      final = true;
      await reloaded.ensureAdTimestampsForEpisode(input);
      const replaced = () => afterPartial.notesService.usePineNotesStore.getState() as unknown as AdTimesState;
      assert.deepEqual(replaced().adSegmentsByKey[sample.episodeKey]?.map((a) => a.startSec), [120, 2400]);
      // A late partial never replaces the final.
      final = false;
      const lookups = () => server.seen.filter((r) => r.url.endsWith('/ad-timestamps/lookup')).length;
      const before = lookups();
      await replaced().ensureAdTimestampsForEpisode({ ...input, audioHash: 'e'.repeat(64) });
      assert.equal(lookups(), before + 1);
      assert.deepEqual(replaced().adSegmentsByKey[sample.episodeKey]?.map((a) => a.startSec), [120, 2400]);
      const afterFinal = h.relaunch();
      await afterFinal.notesService.usePineNotesStore.getState().initializeNotes();
      const saved = afterFinal.notesService.usePineNotesStore.getState() as unknown as AdTimesState;
      assert.deepEqual(saved.adSegmentsByKey[sample.episodeKey]?.map((a) => a.startSec), [120, 2400]);
    } finally {
      server.restore();
      h.cleanup();
    }
  });

  describe('ad times an older version saved are asked for once more (ADR-061)', () => {
    const OLD_AD = { startSec: 100, endSec: 130, confidence: 0.95 };
    const HASH = 'e'.repeat(64);
    const ask = { ...input, smartSkipMode: 'auto' };
    type Answer = { status: number; body: unknown };
    const lookupMiss: Answer = { status: 200, body: { hit: false, adSegments: [] } };
    const hit = (ads: object[], extra: object = {}): Answer => ({
      status: 200,
      body: { hit: true, matchType: 'episodeKey', durationSec: 3600, adSegments: ads, ...extra },
    });
    const pending = (ads: object[]): Answer => ({ status: 202, body: { status: 'pending', partial: true, adSegments: ads, durationSec: 3600 } });
    const ready = (ads: object[]): Answer => ({ status: 200, body: { status: 'ready', adSegments: ads, possibleAdSegments: [], durationSec: 3600 } });

    /** Launches with a row as 1.0.6 wrote it; `lookup` and `request` may change as the test goes. */
    async function launchWithOldRow(sql = '') {
      const h = createNotesRuntimeHarness();
      const answers = { lookup: lookupMiss, request: pending([]) };
      const server = serve((url) => (url.endsWith('/ad-timestamps/request') ? answers.request : answers.lookup));
      await h.notesService.usePineNotesStore.getState().initializeNotes();
      h.runSql(`INSERT INTO ad_timestamps_cache (cache_key, key_type, ad_segments_json, duration_sec, updated_at, duration_updated_at)
        VALUES ('${sample.episodeKey}', 'episodeKey', '${JSON.stringify([OLD_AD])}', 3600, 5, 5); ${sql}`);
      const launch = async () => {
        const store = h.relaunch().notesService.usePineNotesStore;
        await store.getState().initializeNotes();
        const now = () => store.getState() as unknown as AdTimesState;
        return { store, now, starts: () => (now().adSegmentsByKey[sample.episodeKey] ?? []).map((a) => a.startSec) };
      };
      const requests = () => server.seen.filter((r) => r.url.endsWith('/ad-timestamps/request')).length;
      const end = () => {
        server.restore();
        h.cleanup();
      };
      return { h, answers, server, launch, requests, end };
    }

    it('keeps the old times through a partial, then takes the final and is done', async () => {
      const t = await launchWithOldRow();
      try {
        const app = await t.launch();
        const opened = app.store.getState() as unknown as { refreshAdTimesAudience: () => void; resumeAdTimesPolling: () => void };
        opened.refreshAdTimesAudience();
        opened.resumeAdTimesPolling();
        const adCalls = t.server.seen.filter((r) => r.url.includes('/ad-timestamps/')).length;
        assert.equal(adCalls, 0, 'a launch or an opened library asks for nothing');
        // The server may still find them again: a partial with no job, then a pending answer.
        t.answers.lookup = hit([PARTIAL_AD], { partial: true });
        t.answers.request = pending([PARTIAL_AD]);
        await app.now().ensureAdTimestampsForEpisode(input);
        await app.now().askForAdTimes(ask);
        assert.equal(t.requests(), 1);
        assert.deepEqual(app.starts(), [100]);
        assert.deepEqual((await t.launch()).starts(), [100], 'the old times stay saved');

        t.answers.lookup = hit([PARTIAL_AD, LATE_AD]);
        await app.now().ensureAdTimestampsForEpisode({ ...input, audioHash: HASH });
        assert.deepEqual(app.starts(), [120, 2400]);
        const next = await t.launch();
        assert.deepEqual(next.starts(), [120, 2400]);
        await next.now().askForAdTimes(ask);
        assert.equal(t.requests(), 1);
      } finally {
        t.end();
      }
    });

    it('uses the old times the server may still improve, saves them, and stays to be asked for', async () => {
      const t = await launchWithOldRow('DELETE FROM ad_timestamps_cache;');
      try {
        t.answers.lookup = hit([OLD_AD], { redo: 'available' });
        t.answers.request = { status: 202, body: { status: 'pending', partial: true, adSegments: [OLD_AD], durationSec: 3600, redo: 'pending' } };
        for (const session of [1, 2]) {
          const app = await t.launch();
          await app.now().ensureAdTimestampsForEpisode(input);
          await app.now().askForAdTimes(ask);
          assert.equal(t.requests(), session);
          assert.deepEqual(app.starts(), [100]);
        }
        // Another play while the server looks: still the old times, still not done, no second ask.
        const app = await t.launch();
        assert.deepEqual(app.starts(), [100]);
        t.answers.lookup = hit([OLD_AD], { redo: 'pending', retryAfterSec: 5 });
        await app.now().ensureAdTimestampsForEpisode(input);
        await app.now().askForAdTimes(ask);
        assert.equal(t.requests(), 2);
        t.answers.lookup = hit([LATE_AD]);
        await app.now().ensureAdTimestampsForEpisode(input);
        await (await t.launch()).now().askForAdTimes(ask);
        assert.deepEqual(app.starts(), [2400]);
        assert.equal(t.requests(), 2);
      } finally {
        t.end();
      }
    });

    it('never puts older times back when their slow answer lands after the final', async () => {
      const t = await launchWithOldRow();
      try {
        const app = await t.launch();
        t.answers.lookup = hit([OLD_AD], { redo: 'pending' });
        const answered = globalThis.fetch;
        let land = () => {};
        const landed = new Promise<void>((resolve) => (land = resolve));
        globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
          const res = await answered(...args);
          await landed;
          return res;
        }) as typeof fetch;
        const slow = app.now().ensureAdTimestampsForEpisode(input);
        await new Promise((resolve) => setImmediate(resolve));
        globalThis.fetch = answered;
        t.answers.lookup = hit([LATE_AD]);
        await app.now().ensureAdTimestampsForEpisode({ ...input, audioHash: HASH });
        land();
        await slow;
        assert.deepEqual(app.starts(), [2400]);
        assert.deepEqual((await t.launch()).starts(), [2400]);
      } finally {
        t.end();
      }
    });

    /** The store with no saved row, or one this version already finished (`done`). */
    async function launchWith(row: 'none' | 'done') {
      const mark = row === 'done' ? 'UPDATE ad_timestamps_cache SET checked_updated_at = updated_at;' : 'DELETE FROM ad_timestamps_cache;';
      const t = await launchWithOldRow(mark);
      return { t, app: await t.launch() };
    }
    type Puts = { ensureAdTimestampsForEpisode: AdTimesState['ensureAdTimestampsForEpisode'] };
    const lookup = (app: { now: () => Puts }, hash?: string) =>
      app.now().ensureAdTimestampsForEpisode(hash ? { ...input, audioHash: hash } : input);

    it('round 1: a late redo answer never replaces a final for good, new to the device or saved before', async () => {
      const fresh = await launchWith('none');
      try {
        fresh.t.answers.lookup = hit([LATE_AD]);
        await lookup(fresh.app);
        fresh.t.answers.lookup = hit([OLD_AD], { redo: 'available' });
        await lookup(fresh.app, HASH);
        assert.deepEqual(fresh.app.starts(), [2400]);
        assert.deepEqual((await fresh.t.launch()).starts(), [2400]);
      } finally {
        fresh.t.end();
      }
      const done = await launchWith('done');
      try {
        done.t.answers.lookup = hit([LATE_AD], { redo: 'available' });
        await lookup(done.app);
        await done.app.now().askForAdTimes(ask);
        assert.deepEqual(done.app.starts(), [100]);
        assert.equal(done.t.requests(), 0, 'final for good: nothing to ask');
      } finally {
        done.t.end();
      }
    });

    it('round 1: older times put just before an ad-free final do not come back from the disk', async () => {
      const t = await launchWithOldRow('UPDATE ad_timestamps_cache SET duration_sec = NULL, duration_updated_at = NULL;');
      try {
        const app = await t.launch();
        // Both answers land in one turn: the older one is put first.
        const bodies = [hit([OLD_AD], { redo: 'pending' }), hit([])];
        const answered = globalThis.fetch;
        let land = () => {};
        const landed = new Promise<void>((resolve) => (land = resolve));
        globalThis.fetch = (async () => {
          const { status, body } = bodies.shift()!;
          await landed;
          return { ok: true, status, headers: { get: () => null }, text: async () => JSON.stringify(body) };
        }) as unknown as typeof fetch;
        const both = [lookup(app, HASH), lookup(app, 'f'.repeat(64))];
        await new Promise((resolve) => setImmediate(resolve));
        land();
        await Promise.all(both);
        globalThis.fetch = answered;
        assert.deepEqual(app.starts(), []);
        assert.deepEqual((await t.launch()).starts(), []);
      } finally {
        t.end();
      }
    });

    it('round 1: a malformed answer is an error, and the old times stay', async () => {
      for (const adSegments of [undefined, null, 'broken']) {
        const t = await launchWithOldRow();
        try {
          const app = await t.launch();
          t.answers.lookup = { status: 200, body: { hit: true, matchType: 'episodeKey', adSegments } };
          t.answers.request = { status: 200, body: { status: 'ready', adSegments } };
          await lookup(app);
          assert.deepEqual(app.starts(), [100]);
          await app.now().askForAdTimes(ask);
          assert.deepEqual(app.starts(), [100]);
          assert.deepEqual((await t.launch()).starts(), [100]);
        } finally {
          t.end();
        }
      }
    });

    it('round 1: whole older times of a pending ask are saved on a new device, never over a saved row', async () => {
      const pendingRedo = (ads: object[]): Answer => ({ status: 202, body: { status: 'pending', partial: true, adSegments: ads, durationSec: 3600, redo: 'pending' } });
      const { t, app } = await launchWith('none');
      try {
        t.answers.request = pendingRedo([OLD_AD]);
        await app.now().askForAdTimes(ask);
        await new Promise((resolve) => setImmediate(resolve));
        const next = await t.launch();
        assert.deepEqual(next.starts(), [100]);
        t.answers.request = pendingRedo([LATE_AD]);
        await next.now().askForAdTimes(ask);
        assert.equal(t.requests(), 2, 'still to be asked for');
        assert.deepEqual(next.starts(), [100]);
      } finally {
        t.end();
      }
    });

    it('round 1: a redo answer brings the length an old row lacks', async () => {
      const t = await launchWithOldRow('UPDATE ad_timestamps_cache SET duration_sec = NULL, duration_updated_at = NULL;');
      try {
        const app = await t.launch();
        t.answers.lookup = hit([OLD_AD], { redo: 'pending' });
        await lookup(app);
        assert.equal(app.now().adDurationSecByKey[sample.episodeKey], 3600);
        const held = app.now().adSegmentsByKey;
        await lookup(app, HASH);
        assert.equal(app.now().adSegmentsByKey, held, 'the same times are not put again');
      } finally {
        t.end();
      }
    });

    it('round 1: the answer to an ad-free final is no ads, not the times it cleared', async () => {
      const t = await launchWithOldRow();
      try {
        const app = await t.launch();
        t.answers.lookup = hit([]);
        assert.deepEqual(await lookup(app), []);
      } finally {
        t.end();
      }
    });

    it('round 2: older times without ads change nothing: a partial stays, and an episode without times is not renewing', async () => {
      const { t, app } = await launchWith('none');
      try {
        t.answers.lookup = hit([PARTIAL_AD], { partial: true });
        await lookup(app);
        t.answers.lookup = hit([], { redo: 'pending' });
        await lookup(app, HASH);
        assert.deepEqual(app.starts(), [120]);
      } finally {
        t.end();
      }
      const none = await launchWith('none');
      try {
        none.t.answers.lookup = hit([], { redo: 'available' });
        await lookup(none.app);
        // Not renewing: a job's first minutes are used as for any new episode.
        none.t.answers.lookup = hit([PARTIAL_AD], { partial: true });
        await lookup(none.app, HASH);
        assert.deepEqual(none.app.starts(), [120]);
      } finally {
        none.t.end();
      }
    });

    it("round 2: older times without ads still say when to ask", async () => {
      const { t, app } = await launchWith('none');
      try {
        t.answers.lookup = hit([], { redo: 'available', retryAfterSec: 3600 });
        await lookup(app);
        await app.now().askForAdTimes(ask);
        assert.equal(t.requests(), 0);
      } finally {
        t.end();
      }
    });

    it("does not ask before the server's time for a new search", async () => {
      const t = await launchWithOldRow();
      try {
        const app = await t.launch();
        t.answers.lookup = hit([OLD_AD], { redo: 'available', retryAfterSec: 3600 });
        await app.now().ensureAdTimestampsForEpisode(input);
        await app.now().askForAdTimes(ask);
        assert.equal(t.requests(), 0);
        assert.deepEqual(app.starts(), [100]);
      } finally {
        t.end();
      }
    });

    it('is done when the server answers the same old times as final, by lookup or by request', async () => {
      for (const by of ['lookup', 'request'] as const) {
        const t = await launchWithOldRow();
        try {
          const app = await t.launch();
          if (by === 'lookup') t.answers.lookup = hit([OLD_AD], { updatedAt: 5 });
          else t.answers.request = ready([OLD_AD]);
          await app.now().ensureAdTimestampsForEpisode(input);
          await app.now().askForAdTimes(ask);
          await (await t.launch()).now().askForAdTimes(ask);
          assert.equal(t.requests(), by === 'lookup' ? 0 : 1);
          assert.deepEqual(app.starts(), [100]);
        } finally {
          t.end();
        }
      }
    });

    it('clears the old skips, on the device and in its downloads too, when the final has no ads', async () => {
      const OTHER_CUT = 'd'.repeat(64);
      const ads = JSON.stringify([OLD_AD]);
      const t = await launchWithOldRow(`
        INSERT INTO dai_alignments (episode_key, content_hash, anchors_id, version, status, ad_segments_json, updated_at)
        VALUES ('${sample.episodeKey}', '${HASH}', 'old', ${DAI_ALIGN_VERSION}, 'aligned', '${ads}', 5),
          ('${sample.episodeKey}', '${OTHER_CUT}', 'old', ${DAI_ALIGN_VERSION}, 'divergent', '[]', 5),
          ('${'9'.repeat(64)}', '${HASH}', 'old', ${DAI_ALIGN_VERSION}, 'aligned', '${ads}', 5);
        INSERT INTO dai_track_alignments (episode_key, content_hash, track_sha256, timeline_digest, version, status, ad_segments_json, updated_at)
        VALUES ('${sample.episodeKey}', '${HASH}', 'old', 'old', ${DAI_TRACK_ALIGN_VERSION}, 'aligned', '${ads}', 5);`);
      type Aligned = { alignedAdSegmentsByFile: Record<string, unknown>; divergentFiles: Record<string, unknown> };
      const aligned = (app: { now: () => unknown }) => {
        const s = app.now() as Aligned;
        return [Object.keys(s.alignedAdSegmentsByFile), Object.keys(s.divergentFiles)];
      };
      try {
        const app = await t.launch();
        const cleared = [[alignedFileKey('9'.repeat(64), HASH)], [alignedFileKey(sample.episodeKey, OTHER_CUT)]];
        assert.equal(aligned(app)[0].length, 2);
        t.answers.request = ready([]);
        await app.now().askForAdTimes(ask);
        assert.deepEqual(app.starts(), []);
        assert.deepEqual(aligned(app), cleared);
        await new Promise((resolve) => setImmediate(resolve));
        const next = await t.launch();
        assert.deepEqual(next.starts(), []);
        assert.deepEqual(aligned(next), cleared);
      } finally {
        t.end();
      }
    });

    it('keeps the old times after a refusal, and asks again in the next session only', async () => {
      const t = await launchWithOldRow();
      try {
        t.answers.request = { status: 200, body: { status: 'unavailable', reason: 'capped', retryAfterSec: 1 } };
        for (const session of [1, 2]) {
          const app = await t.launch();
          await app.now().askForAdTimes(ask);
          await app.now().askForAdTimes(ask);
          assert.equal(t.requests(), session);
          assert.deepEqual(app.starts(), [100]);
        }
      } finally {
        t.end();
      }
    });

    it("does not ask for an exact match of the file, nor for a note's ad times", async () => {
      const t = await launchWithOldRow(`INSERT INTO ad_timestamps_cache (cache_key, key_type, ad_segments_json, updated_at)
        VALUES ('${HASH}', 'audioHash', '[]', 5);`);
      try {
        const app = await t.launch();
        await app.now().ensureAdTimestampsForEpisode({ ...input, audioHash: HASH });
        await app.now().askForAdTimes({ ...ask, hasLocalFile: true });
        assert.equal(t.requests(), 0);
        const note = { ...sample, adSegments: [{ ...OLD_AD, source: 'ai' as const }] };
        app.store.setState({ notes: [note], notesByKey: { [sample.episodeKey]: note } });
        await app.now().askForAdTimes(ask);
        assert.equal(t.requests(), 0);
      } finally {
        t.end();
      }
    });
  });

  it('asks with the public identity only, never for a private feed or with Smart Skip off', async () => {
    const h = createNotesRuntimeHarness();
    const server = serve(() => ({ status: 202, body: { status: 'pending', partial: false, retryAfterSec: 5 } }));
    try {
      await h.notesService.usePineNotesStore.getState().initializeNotes();
      await state(h).askForAdTimes({ ...input, smartSkipMode: 'off' });
      await state(h).askForAdTimes({ ...input, feedUrl: `${sample.feedUrl}?token=member`, smartSkipMode: 'auto' });
      await state(h).askForAdTimes({ ...input, username: 'member', smartSkipMode: 'auto' });
      await state(h).askForAdTimes({ ...input, isImportedMedia: true, smartSkipMode: 'auto' });
      const adRequests = () => server.seen.filter((r) => r.url.includes('/ad-timestamps/'));
      assert.deepEqual(adRequests(), []);

      await state(h).askForAdTimes({ ...input, smartSkipMode: 'manual' });
      assert.deepEqual(adRequests(), [
        {
          url: 'https://spruceapp.fm/api/notes/ad-timestamps/request',
          body: { episodeKey: sample.episodeKey, feedUrl: sample.feedUrl, guid: sample.episodeGuid, acceptsRedo: true },
          auth: null,
        },
      ]);
    } finally {
      (h.notesService.usePineNotesStore.getState() as unknown as { pauseAdTimesPolling: () => void }).pauseAdTimesPolling();
      server.restore();
      h.cleanup();
    }
  });

  it('never starts paid Notes on download whether or not a free ad job runs (ADR-056, amends ADR-012)', async () => {
    const run = async (askFirst: boolean) => {
      const h = createNotesRuntimeHarness();
      const server = serve((url) =>
        url.endsWith('/ad-timestamps/request')
          ? { status: 202, body: { status: 'pending', partial: false } }
          : url.endsWith('/ad-timestamps/lookup')
            ? { status: 200, body: { hit: false, adSegments: [] } }
            : { status: 503, body: { error: 'SERVER_ERROR' } }
      );
      try {
        const store = h.notesService.usePineNotesStore;
        await store.getState().initializeNotes();
        store.setState({
          wallet: { ...EMPTY_NOTES_WALLET, creditKey: SAMPLE_CREDIT_KEY, balanceMicros: 5_000_000, balanceUsd: 5 },
          preferences: { ...DEFAULT_NOTES_PREFERENCES, autoCaptureListened: true },
        });
        if (askFirst) await state(h).askForAdTimes({ ...input, smartSkipMode: 'auto' });
        await state(h).onEpisodeDownloaded(input);
        return server.seen.some((r) => r.url.endsWith('/notes/lookup') || r.url.endsWith('/notes/queue'));
      } finally {
        server.restore();
        h.cleanup();
      }
    };
    assert.equal(await run(false), false);
    assert.equal(await run(true), false);
  });

  it('leaves paid Notes to listening when the lookup says a free job runs, though no ask was answered (Astra F7)', async () => {
    const h = createNotesRuntimeHarness();
    const server = serve((url) =>
      url.endsWith('/ad-timestamps/lookup')
        ? { status: 200, body: { hit: false, matchType: null, adSegments: [], partial: false, status: 'pending', retryAfterSec: 5 } }
        : { status: 503, body: { error: 'SERVER_ERROR' } }
    );
    try {
      const store = h.notesService.usePineNotesStore;
      await store.getState().initializeNotes();
      store.setState({
        wallet: { ...EMPTY_NOTES_WALLET, creditKey: SAMPLE_CREDIT_KEY, balanceMicros: 5_000_000, balanceUsd: 5 },
        preferences: { ...DEFAULT_NOTES_PREFERENCES, autoCaptureListened: true },
      });
      const result = await state(h).onEpisodeDownloaded(input);
      assert.equal(result.queued, false);
      assert.equal(server.seen.some((r) => r.url.endsWith('/notes/lookup') || r.url.endsWith('/notes/queue')), false);
      // And a pending answer is no miss: the next lookup asks the server again.
      const lookups = () => server.seen.filter((r) => r.url.endsWith('/ad-timestamps/lookup')).length;
      const before = lookups();
      await state(h).ensureAdTimestampsForEpisode(input);
      assert.equal(lookups(), before + 1);
      // The job is known to run: a play polls it rather than asking for another.
      await state(h).askForAdTimes({ ...input, smartSkipMode: 'auto' });
      assert.equal(server.seen.filter((r) => r.url.endsWith('/ad-timestamps/request')).length, 0);
    } finally {
      server.restore();
      h.cleanup();
    }
  });

  it('lets the next request restart a job a partial was left by (Astra F6, Carbon F3, Neon F5)', async () => {
    const h = createNotesRuntimeHarness();
    const server = serve((url) =>
      url.endsWith('/ad-timestamps/lookup')
        ? { status: 200, body: { hit: true, matchType: 'episodeKey', durationSec: 3600, partial: true, adSegments: [PARTIAL_AD] } }
        : url.endsWith('/ad-timestamps/request')
          ? { status: 202, body: { status: 'pending', partial: false } }
          : { status: 503, body: { error: 'SERVER_ERROR' } }
    );
    try {
      const store = h.notesService.usePineNotesStore;
      await store.getState().initializeNotes();
      store.setState({
        wallet: { ...EMPTY_NOTES_WALLET, creditKey: SAMPLE_CREDIT_KEY, balanceMicros: 5_000_000, balanceUsd: 5 },
        preferences: { ...DEFAULT_NOTES_PREFERENCES, autoCaptureListened: true },
      });
      // Downloads never start paid Notes (ADR-056), and a partial with no running job is no miss.
      await state(h).onEpisodeDownloaded(input);
      assert.equal(server.seen.some((r) => r.url.endsWith('/notes/lookup') || r.url.endsWith('/notes/queue')), false);
      const lookups = () => server.seen.filter((r) => r.url.endsWith('/ad-timestamps/lookup')).length;
      const before = lookups();
      await state(h).ensureAdTimestampsForEpisode(input);
      assert.equal(lookups(), before + 1);
      // Its first minutes are kept, and a play asks, which restarts the job.
      assert.deepEqual(state(h).adSegmentsByKey[sample.episodeKey]?.map((a) => a.startSec), [120]);
      await state(h).askForAdTimes({ ...input, smartSkipMode: 'auto' });
      assert.equal(server.seen.filter((r) => r.url.endsWith('/ad-timestamps/request')).length, 1);
    } finally {
      server.restore();
      h.cleanup();
    }
  });

  it('never sends a GUID made from the audio link (Astra F1)', async () => {
    const h = createNotesRuntimeHarness();
    const server = serve(() => ({ status: 202, body: { status: 'pending', partial: false } }));
    try {
      await h.notesService.usePineNotesStore.getState().initializeNotes();
      await state(h).askForAdTimes({ ...input, episodeGuid: `${sample.mediaUrl}?listener_id=42`, smartSkipMode: 'auto' });
      assert.equal(server.seen.filter((r) => r.url.includes('/ad-timestamps/')).length, 0);
    } finally {
      server.restore();
      h.cleanup();
    }
  });

  it('holds the next ask for a partial audio-hash answer that says no job runs (Neon F2, Carbon F3)', async () => {
    const h = createNotesRuntimeHarness();
    const server = serve((url) =>
      url.endsWith('/ad-timestamps/lookup')
        ? {
            status: 200,
            body: { hit: true, matchType: 'audioHash', partial: true, adSegments: [PARTIAL_AD], status: 'unavailable', reason: 'capped', retryAfterSec: 300 },
          }
        : { status: 202, body: { status: 'pending', partial: false } }
    );
    try {
      await h.notesService.usePineNotesStore.getState().initializeNotes();
      await state(h).ensureAdTimestampsForEpisode({ ...input, audioHash: 'e'.repeat(64) });
      await state(h).askForAdTimes({ ...input, smartSkipMode: 'auto' });
      assert.equal(server.seen.filter((r) => r.url.endsWith('/ad-timestamps/request')).length, 0);
      const exact = (h.notesService.usePineNotesStore.getState() as unknown as { exactAdSegmentsByAudioHash: Record<string, unknown> })
        .exactAdSegmentsByAudioHash;
      assert.equal(exact['e'.repeat(64)], undefined);
    } finally {
      server.restore();
      h.cleanup();
    }
  });

  it("asks for a stream though the episode's old file had an exact match (Astra F21)", async () => {
    const h = createNotesRuntimeHarness();
    const server = serve((url) =>
      url.endsWith('/ad-timestamps/lookup')
        ? { status: 200, body: { hit: true, matchType: 'audioHash', adSegments: [PARTIAL_AD] } }
        : { status: 202, body: { status: 'pending', partial: false } }
    );
    try {
      await h.notesService.usePineNotesStore.getState().initializeNotes();
      await state(h).ensureAdTimestampsForEpisode({ ...input, audioHash: 'e'.repeat(64) });
      const requests = () => server.seen.filter((r) => r.url.endsWith('/ad-timestamps/request')).length;
      await state(h).askForAdTimes({ ...input, smartSkipMode: 'auto', hasLocalFile: true });
      assert.equal(requests(), 0);
      await state(h).askForAdTimes({ ...input, smartSkipMode: 'auto', hasLocalFile: false });
      assert.equal(requests(), 1);
    } finally {
      server.restore();
      h.cleanup();
    }
  });

  it("asks no sooner than the time an unavailable lookup gives (Neon F7, Carbon F7)", async () => {
    const h = createNotesRuntimeHarness();
    const server = serve((url) =>
      url.endsWith('/ad-timestamps/lookup')
        ? { status: 200, body: { hit: false, adSegments: [], status: 'unavailable', reason: 'capped', retryAfterSec: 300 } }
        : { status: 202, body: { status: 'pending', partial: false } }
    );
    try {
      await h.notesService.usePineNotesStore.getState().initializeNotes();
      await state(h).ensureAdTimestampsForEpisode(input);
      await state(h).askForAdTimes({ ...input, smartSkipMode: 'auto' });
      assert.equal(server.seen.filter((r) => r.url.endsWith('/ad-timestamps/request')).length, 0);
    } finally {
      server.restore();
      h.cleanup();
    }
  });

  it('never lets a late partial undo an ad-free final (Astra F15)', async () => {
    const h = createNotesRuntimeHarness();
    let body: unknown = { hit: true, matchType: 'episodeKey', durationSec: 3600, adSegments: [] };
    const server = serve(() => ({ status: 200, body }));
    try {
      await h.notesService.usePineNotesStore.getState().initializeNotes();
      await state(h).ensureAdTimestampsForEpisode(input);
      // An ad-free final keeps nothing in the maps, and still nothing is asked for.
      await state(h).askForAdTimes({ ...input, smartSkipMode: 'auto' });
      assert.equal(server.seen.filter((r) => r.url.endsWith('/ad-timestamps/request')).length, 0);
      body = { hit: true, matchType: 'episodeKey', durationSec: 3600, partial: true, status: 'pending', adSegments: [PARTIAL_AD] };
      await state(h).ensureAdTimestampsForEpisode({ ...input, audioHash: 'e'.repeat(64) });
      assert.equal(server.seen.filter((r) => r.url.endsWith('/ad-timestamps/lookup')).length, 2);
      assert.equal(state(h).adSegmentsByKey[sample.episodeKey], undefined);
    } finally {
      server.restore();
      h.cleanup();
    }
  });

  it("keeps the episode's own ad times for a stream when an exact match arrives for the file", async () => {
    const h = createNotesRuntimeHarness();
    let body: unknown = { hit: true, matchType: 'episodeKey', durationSec: 3600, partial: true, status: 'pending', adSegments: [PARTIAL_AD] };
    const server = serve(() => ({ status: 200, body }));
    try {
      await h.notesService.usePineNotesStore.getState().initializeNotes();
      await state(h).ensureAdTimestampsForEpisode(input);
      body = { hit: true, matchType: 'audioHash', adSegments: [PARTIAL_AD, LATE_AD] };
      await state(h).ensureAdTimestampsForEpisode({ ...input, audioHash: 'e'.repeat(64) });
      const after = h.notesService.usePineNotesStore.getState() as unknown as AdTimesState & {
        exactAdSegmentsByAudioHash: Record<string, NoteAdSegment[]>;
      };
      assert.deepEqual(after.exactAdSegmentsByAudioHash['e'.repeat(64)]?.map((a) => a.startSec), [120, 2400]);
      assert.deepEqual(after.adSegmentsByKey[sample.episodeKey]?.map((a) => a.startSec), [120]);
      // The episode's job is not done by the file's match: its next partial still lands.
      body = { hit: true, matchType: 'episodeKey', durationSec: 3600, partial: true, status: 'pending', adSegments: [PARTIAL_AD, MIDDLE_AD] };
      await state(h).ensureAdTimestampsForEpisode({ ...input, audioHash: 'f'.repeat(64) });
      assert.deepEqual(state(h).adSegmentsByKey[sample.episodeKey]?.map((a) => a.startSec), [120, 600]);
    } finally {
      server.restore();
      h.cleanup();
    }
  });
});

describe('DAI alignment: the notes store (ADR-049)', () => {
  type DaiState = {
    initializeNotes: () => Promise<void>;
    exactAdSegmentsByAudioHash: Record<string, NoteAdSegment[]>;
    alignedAdSegmentsByFile: Record<string, NoteAdSegment[]>;
    alignedPossibleAdSegmentsByFile: Record<string, NoteAdSegment[]>;
    episodeAudioHashById: Record<string, string>;
    episodeContentHashById: Record<string, { contentHash: string; downloadedAt?: number }>;
    ensureAdTimestampsForEpisode: (input: Record<string, unknown>) => Promise<NoteAdSegment[]>;
    onEpisodeDownloaded: (input: Record<string, unknown>) => Promise<{ queued: boolean }>;
  };
  const sample = makeSampleNote();
  const input = {
    episodeId: 'local_ep_1',
    podcastTitle: sample.podcastTitle,
    episodeTitle: sample.episodeTitle,
    feedUrl: sample.feedUrl,
    episodeGuid: sample.episodeGuid,
    mediaUrl: sample.mediaUrl,
    durationSec: 1100,
  };
  const content = [randomFrames(9375, rng(11)), randomFrames(6250, rng(12))];
  const server = buildCut(content, [{ adSec: 30 }, { block: 0 }, { adSec: 60 }, { block: 1 }], rng(13));
  const cut = buildCut(content, [{ adSec: 40 }, { block: 0 }, { adSec: 45 }, { block: 1 }, { adSec: 30 }], rng(14));
  const listener = { ...cut, frames: noisy(cut.frames, 0.1, rng(15)) };
  const finalBody = { hit: true, matchType: 'episodeKey', durationSec: server.durationSec, adSegments: server.ads.map((a) => ({ ...a, confidence: 0.9 })), daiAnchors: wireAnchors(server) };
  const sha256 = (filePath: string) => crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');

  async function until(check: () => boolean): Promise<void> {
    for (let i = 0; i < 2000 && !check(); i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.ok(check(), 'timed out');
  }

  /** A harness with one downloaded episode at `episode.mp3`, the fake decoder, and `fetch` answering `answer`. */
  function setUp(answer: (url: string, body: Record<string, unknown>) => unknown) {
    const h = createNotesRuntimeHarness();
    const filePath = path.join(h.docsDir, 'episode.mp3');
    fs.writeFileSync(filePath, Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 251)));
    const fileUri = `file://${filePath}`;
    const decoder = fakeDecoder(listener);
    h.pineStoreState.episodes = [{ id: 'local_ep_1', downloadStatus: 'downloaded', localFileUri: fileUri, downloadedAt: 1000 }];
    const phasesAsked = new Set<number>();
    h.pineStoreState.fingerprintWindow = async (uri, startSec, durationSec, phases, deadlineMs) => {
      assert.equal(uri, fileUri);
      phasesAsked.add(phases);
      const w = await decoder.decode(startSec, durationSec, deadlineMs);
      return { startSec: w.startSec, phases: w.phases.map(encodeFrames), fileDurationSec: w.fileDurationSec };
    };
    const lookups: Record<string, unknown>[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith('/ad-timestamps/lookup')) lookups.push(body);
      return new Response(JSON.stringify(answer(url, body)), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const state = () => h.notesService.usePineNotesStore.getState() as unknown as DaiState;
    const done = () => {
      globalThis.fetch = origFetch;
      h.cleanup();
    };
    return { h, filePath, fileUri, decoder, phasesAsked, lookups, state, done };
  }

  it('asks for anchors only with a downloaded file, aligns it once, and keeps it for that file', async () => {
    const t = setUp(() => finalBody);
    try {
      await t.state().initializeNotes();
      await t.state().ensureAdTimestampsForEpisode(input);
      assert.equal(t.lookups[0]?.includeAnchors, undefined, 'a stream never asks for anchors');
      assert.equal(t.decoder.calls.length, 0);

      await t.state().onEpisodeDownloaded({ ...input, localFilePath: t.fileUri });
      assert.equal(t.lookups[1]?.includeAnchors, true);
      const contentHash = sha256(t.filePath);
      await until(() => Boolean(t.state().alignedAdSegmentsByFile[alignedFileKey(sample.episodeKey, contentHash)]));
      assert.deepEqual(t.state().episodeContentHashById.local_ep_1, { contentHash, downloadedAt: 1000 });
      assert.deepEqual([...t.phasesAsked], [2], 'every window at two phases, 32 ms apart');
      assert.equal(t.state().exactAdSegmentsByAudioHash[t.state().episodeAudioHashById.local_ep_1], undefined, "never in the server's exact maps");
      assert.equal(t.h.pineStoreState.audioAlignReleases, 1, 'the decoder lets go of the file after the job');
      const aligned = t.state().alignedAdSegmentsByFile[alignedFileKey(sample.episodeKey, contentHash)].map((a) => [a.startSec, a.endSec]);
      // Splices found by edge words; a synthetic end edge reads two hops late (daiAlignment.test.ts).
      // The server's cut ends with show: the listener's post-roll is the Skip Ad button only.
      const expected = inward(listener.ads.slice(0, 2), listener.durationSec, DAI_SPLICE_MARGIN_SEC);
      assert.equal(t.state().alignedPossibleAdSegmentsByFile[alignedFileKey(sample.episodeKey, contentHash)]?.length, 1);
      assert.deepEqual(aligned.length, expected.length);
      aligned.forEach(([start, end], i) => {
        const tail = expected[i].startSec > 0.05 ? 2 * DAI_FP_HOP_SEC : 0;
        assert.ok(Math.abs(start - expected[i].startSec - tail) <= 0.15 && Math.abs(end - expected[i].endSec) <= 0.15, JSON.stringify(aligned));
      });

      // A relaunch has the kept result once launch is done (review Neon F7, Carbon F7), without decoding.
      const calls = t.decoder.calls.length;
      const again = t.h.relaunch();
      const relaunched = () => again.notesService.usePineNotesStore.getState() as unknown as DaiState;
      await relaunched().initializeNotes();
      assert.deepEqual(relaunched().alignedAdSegmentsByFile[alignedFileKey(sample.episodeKey, contentHash)]?.map((a) => [a.startSec, a.endSec]), aligned);
      assert.equal(t.decoder.calls.length, calls);
    } finally {
      t.done();
    }
  });

  /** An aligned full-track row of older ad times for the downloaded file. */
  const olderTrackRow = (contentHash: string) =>
    `INSERT INTO dai_track_alignments (episode_key, content_hash, track_sha256, timeline_digest, version, status, ad_segments_json, updated_at)
     VALUES ('${sample.episodeKey}', '${contentHash}', 'old', 'old', ${DAI_TRACK_ALIGN_VERSION}, 'aligned', '[{"startSec":500,"endSec":530}]', 5);`;

  it('round 1: new anchors take over from an older full-track result once they are aligned, for good (ADR-061)', async () => {
    const t = setUp(() => finalBody);
    try {
      const key = alignedFileKey(sample.episodeKey, sha256(t.filePath));
      await t.state().initializeNotes();
      t.h.runSql(olderTrackRow(sha256(t.filePath)));
      const app = t.h.relaunch().notesService.usePineNotesStore;
      const now = () => app.getState() as unknown as DaiState;
      await now().initializeNotes();
      assert.equal(now().alignedAdSegmentsByFile[key][0].startSec, 500);
      await now().onEpisodeDownloaded({ ...input, localFilePath: t.fileUri });
      assert.equal(now().alignedAdSegmentsByFile[key][0].startSec, 500, 'the old times until the new ones are there');
      await until(() => now().alignedAdSegmentsByFile[key][0].startSec !== 500);
      const taken = now().alignedAdSegmentsByFile[key].length;
      const next = t.h.relaunch().notesService.usePineNotesStore;
      await next.getState().initializeNotes();
      const kept = (next.getState() as unknown as DaiState).alignedAdSegmentsByFile[key];
      assert.equal(kept.length, taken);
      assert.notEqual(kept[0].startSec, 500);
    } finally {
      t.done();
    }
  });

  it('round 2: older times without ads are never aligned over what a download holds (ADR-061)', async () => {
    const t = setUp(() => ({ ...finalBody, adSegments: [], redo: 'available' }));
    try {
      const contentHash = sha256(t.filePath);
      const key = alignedFileKey(sample.episodeKey, contentHash);
      await t.state().initializeNotes();
      t.h.runSql(`INSERT INTO dai_alignments (episode_key, content_hash, anchors_id, version, status, ad_segments_json, updated_at)
        VALUES ('${sample.episodeKey}', '${contentHash}', 'old', ${DAI_ALIGN_VERSION}, 'aligned', '[{"startSec":500,"endSec":530}]', 5);
        INSERT INTO ad_timestamps_cache (cache_key, key_type, ad_segments_json, duration_sec, updated_at, duration_updated_at)
        VALUES ('${sample.episodeKey}', 'episodeKey', '[{"startSec":100,"endSec":130}]', 1100, 5, 5);`);
      const app = t.h.relaunch().notesService.usePineNotesStore;
      await app.getState().initializeNotes();
      const now = () => app.getState() as unknown as DaiState;
      await now().onEpisodeDownloaded({ ...input, localFilePath: t.fileUri });
      for (let i = 0; i < 300; i += 1) await new Promise((resolve) => setImmediate(resolve));
      assert.equal(now().alignedAdSegmentsByFile[key]?.[0]?.startSec, 500);
      assert.equal(t.decoder.calls.length, 0);
    } finally {
      t.done();
    }
  });

  it('round 2: an alignment row is read after the deletes asked for before it (ADR-061)', async () => {
    const h = createNotesRuntimeHarness();
    try {
      await h.notesService.usePineNotesStore.getState().initializeNotes();
      const contentHash = 'c'.repeat(64);
      h.runSql(olderTrackRow(contentHash));
      type Rows = {
        deleteAlignedDaiRows(episodeKey: string): Promise<void>;
        loadDaiTrackAlignment(episodeKey: string, contentHash: string): Promise<unknown>;
      };
      const rows = h.notesStorage.NotesStorage as unknown as Rows;
      assert.ok(await rows.loadDaiTrackAlignment(sample.episodeKey, contentHash));
      const cleared = rows.deleteAlignedDaiRows(sample.episodeKey);
      assert.equal(await rows.loadDaiTrackAlignment(sample.episodeKey, contentHash), null);
      await cleared;
    } finally {
      h.cleanup();
    }
  });

  it('final check: an older full-track row the player does not hold goes too when new anchors are aligned (ADR-061)', async () => {
    const t = setUp(() => finalBody);
    try {
      const key = alignedFileKey(sample.episodeKey, sha256(t.filePath));
      await t.state().initializeNotes();
      // On the disk only: its read at launch failed, or its run ended as the final came.
      t.h.runSql(olderTrackRow(sha256(t.filePath)));
      await t.state().onEpisodeDownloaded({ ...input, localFilePath: t.fileUri });
      await until(() => Boolean(t.state().alignedAdSegmentsByFile[key]));
      const app = t.h.relaunch().notesService.usePineNotesStore;
      await app.getState().initializeNotes();
      const kept = (app.getState() as unknown as DaiState).alignedAdSegmentsByFile[key];
      assert.deepEqual(kept.map((a) => a.startSec), t.state().alignedAdSegmentsByFile[key].map((a) => a.startSec));
    } finally {
      t.done();
    }
  });

  it('round 2: new anchors take over though the older full-track row is gone already (ADR-061)', async () => {
    const t = setUp(() => finalBody);
    try {
      const key = alignedFileKey(sample.episodeKey, sha256(t.filePath));
      await t.state().initializeNotes();
      t.h.runSql(olderTrackRow(sha256(t.filePath)));
      const next = t.h.relaunch();
      const app = next.notesService.usePineNotesStore;
      const now = () => app.getState() as unknown as DaiState;
      await now().initializeNotes();
      assert.equal(now().alignedAdSegmentsByFile[key][0].startSec, 500);
      t.h.runSql('DELETE FROM dai_track_alignments;');
      await now().onEpisodeDownloaded({ ...input, localFilePath: t.fileUri });
      await until(() => now().alignedAdSegmentsByFile[key][0].startSec !== 500);
    } finally {
      t.done();
    }
  });

  it('round 1: an ad-free final ends an alignment of the older times while it runs (ADR-061)', async () => {
    let body: unknown = { ...finalBody, redo: 'pending' };
    const t = setUp(() => body);
    try {
      const key = alignedFileKey(sample.episodeKey, sha256(t.filePath));
      await t.state().initializeNotes();
      await t.state().onEpisodeDownloaded({ ...input, localFilePath: t.fileUri });
      await until(() => t.decoder.calls.length > 0);
      body = { hit: true, matchType: 'episodeKey', durationSec: server.durationSec, adSegments: [] };
      await t.state().ensureAdTimestampsForEpisode(input);
      for (let i = 0; i < 300; i += 1) await new Promise((resolve) => setImmediate(resolve));
      assert.equal(t.state().alignedAdSegmentsByFile[key], undefined);
      // Nor does a later play of the file bring them back.
      await t.state().ensureAdTimestampsForEpisode({ ...input, localFilePath: t.fileUri });
      for (let i = 0; i < 300; i += 1) await new Promise((resolve) => setImmediate(resolve));
      assert.equal(t.state().alignedAdSegmentsByFile[key], undefined);
    } finally {
      t.done();
    }
  });

  it('a download replaced by another cut: its content hash is found again, and the old times are not its own (review Carbon F2, Astra F2)', async () => {
    const t = setUp(() => finalBody);
    try {
      await t.state().initializeNotes();
      await t.state().onEpisodeDownloaded({ ...input, localFilePath: t.fileUri });
      const first = sha256(t.filePath);
      await until(() => Boolean(t.state().alignedAdSegmentsByFile[alignedFileKey(sample.episodeKey, first)]));
      // Downloaded again at the same address: other bytes, a new download time.
      fs.writeFileSync(t.filePath, Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 7) % 253)));
      t.h.pineStoreState.episodes = [{ id: 'local_ep_1', downloadStatus: 'downloaded', localFileUri: t.fileUri, downloadedAt: 2000 }];
      // Before its own hash is found, the new download never takes the old one's times.
      const noted = t.state().episodeContentHashById.local_ep_1;
      assert.equal(resolveAlignedContentHash({ noted, downloadedAt: 2000, playingLocalFile: true }), undefined);
      await t.state().onEpisodeDownloaded({ ...input, localFilePath: t.fileUri });
      const second = sha256(t.filePath);
      await until(() => t.state().episodeContentHashById.local_ep_1?.contentHash === second);
      assert.equal(t.state().episodeContentHashById.local_ep_1?.downloadedAt, 2000);
      assert.notEqual(first, second);
    } finally {
      t.done();
    }
  });

  it('a hash that fails, or is found again, keeps the download’s alignment in use (review round 2, Astra F8, DeepSeek F4)', async () => {
    const t = setUp(() => finalBody);
    try {
      await t.state().initializeNotes();
      await t.state().onEpisodeDownloaded({ ...input, localFilePath: t.fileUri });
      const contentHash = sha256(t.filePath);
      await until(() => Boolean(t.state().alignedAdSegmentsByFile[alignedFileKey(sample.episodeKey, contentHash)]));
      // A play while the app is suspended: the native hash is cancelled.
      t.h.pineStoreState.hashFails = true;
      const pending = t.state().ensureAdTimestampsForEpisode({ ...input, localFilePath: t.fileUri });
      assert.deepEqual(t.state().episodeContentHashById.local_ep_1, { contentHash, downloadedAt: 1000 }, 'kept while it is found again');
      await pending;
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(t.state().episodeContentHashById.local_ep_1, { contentHash, downloadedAt: 1000 }, 'kept when that fails');
    } finally {
      t.done();
    }
  });

  it('notes the download’s content hash even when a sampled-hash exact match answers first (review round 2, DeepSeek F1)', async () => {
    const t = setUp(() => finalBody);
    try {
      await t.state().initializeNotes();
      await t.state().ensureAdTimestampsForEpisode({ ...input, localFilePath: t.fileUri });
      const sampled = t.state().episodeAudioHashById.local_ep_1;
      const store = t.h.notesService.usePineNotesStore;
      store.setState({ exactAdSegmentsByAudioHash: { ...t.state().exactAdSegmentsByAudioHash, [sampled]: [{ startSec: 1200, endSec: 1260, confidence: 0.9, source: 'ai' }] } } as never);
      store.setState({ episodeContentHashById: {} } as never);
      await t.state().ensureAdTimestampsForEpisode({ ...input, localFilePath: t.fileUri });
      await until(() => Boolean(t.state().episodeContentHashById.local_ep_1));
      assert.equal(t.state().episodeContentHashById.local_ep_1.contentHash, sha256(t.filePath));
    } finally {
      t.done();
    }
  });

  // Final check, Carbon F2: two cuts of one size can share the sampled bytes, so a sampled-hash
  // exact answer never stands in for the download's alignment.
  const exactBody = { hit: true, matchType: 'audioHash', durationSec: server.durationSec, adSegments: [{ startSec: 600, endSec: 660, confidence: 0.9 }] };
  const exactOrFinal = (_url: string, body: Record<string, unknown>) => (body.audioHash ? exactBody : finalBody);

  it('an exact answer for a download brings the episode’s anchors too, and the download is aligned (final check, Carbon F2)', async () => {
    const t = setUp(exactOrFinal);
    try {
      await t.state().initializeNotes();
      await t.state().onEpisodeDownloaded({ ...input, localFilePath: t.fileUri });
      assert.ok(t.lookups[0]?.audioHash, 'the download’s own lookup');
      const contentHash = sha256(t.filePath);
      await until(() => Boolean(t.state().alignedAdSegmentsByFile[alignedFileKey(sample.episodeKey, contentHash)]));
      const anchorsAsk = t.lookups[1];
      assert.deepEqual([anchorsAsk?.episodeKey, anchorsAsk?.audioHash, anchorsAsk?.includeAnchors], [sample.episodeKey, undefined, true], 'the episode key alone, for its anchors');
      assert.ok(Object.keys(t.state().exactAdSegmentsByAudioHash).length > 0, 'the exact answer is kept');
    } finally {
      t.done();
    }
  });

  for (const entry of ['play', 'download'] as const) {
    it(`an exact match already held still brings the anchors at ${entry}, once a session (final check, Carbon F2)`, async () => {
      let answer: (url: string, body: Record<string, unknown>) => unknown = () => ({ hit: false });
      const t = setUp((url, body) => answer(url, body));
      try {
        await t.state().initializeNotes();
        await t.state().ensureAdTimestampsForEpisode({ ...input, localFilePath: t.fileUri });
        answer = exactOrFinal;
        const sampled = t.state().episodeAudioHashById.local_ep_1;
        assert.ok(sampled);
        const store = t.h.notesService.usePineNotesStore;
        store.setState({ exactAdSegmentsByAudioHash: { [sampled]: exactBody.adSegments.map((a) => ({ ...a, source: 'ai' as const })) } } as never);
        const asked = t.lookups.length;
        const trigger = () =>
          entry === 'play'
            ? t.state().ensureAdTimestampsForEpisode({ ...input, localFilePath: t.fileUri })
            : t.state().onEpisodeDownloaded({ ...input, localFilePath: t.fileUri });
        await trigger();
        await until(() => Boolean(t.state().alignedAdSegmentsByFile[alignedFileKey(sample.episodeKey, sha256(t.filePath))]));
        assert.deepEqual(t.lookups.slice(asked).map((l) => [l.episodeKey, l.audioHash, l.includeAnchors]), [[sample.episodeKey, undefined, true]]);
        await trigger();
        assert.equal(t.lookups.length, asked + 1, 'once a session');
      } finally {
        t.done();
      }
    });
  }

  it('a finished paid note lifts the lookup miss, so the next play brings its anchors (review Carbon F8)', async () => {
    let answer: unknown = { hit: false };
    const t = setUp(() => answer);
    try {
      await t.state().initializeNotes();
      await t.state().ensureAdTimestampsForEpisode({ ...input, localFilePath: t.fileUri });
      assert.equal(t.lookups.length, 1);
      await t.state().ensureAdTimestampsForEpisode({ ...input, localFilePath: t.fileUri });
      assert.equal(t.lookups.length, 1, 'a fresh miss holds the next lookup');
      // The paid note for this episode finishes on the server.
      const note = makeSampleNote({ episodeKey: sample.episodeKey, status: 'processing', jobId: 'job_dai', durationSec: 1100, adSegments: [] });
      answer = {
        jobId: 'job_dai',
        episodeKey: note.episodeKey,
        status: 'ready',
        note: { episodeKey: note.episodeKey, summary: 'S', transcript: [], adSegments: server.ads, measuredDurationSec: server.durationSec },
      };
      const store = t.h.notesService.usePineNotesStore;
      store.setState({
        notes: [note],
        notesByKey: { [note.episodeKey]: note },
        wallet: { ...EMPTY_NOTES_WALLET, creditKey: SAMPLE_CREDIT_KEY, balanceMicros: 500_000, balanceUsd: 0.5 },
      });
      await store.getState().pollPendingJobs();
      store.getState().pauseJobPolling();
      answer = finalBody;
      await t.state().ensureAdTimestampsForEpisode({ ...input, localFilePath: t.fileUri });
      assert.equal(t.lookups.length, 2);
      assert.equal(t.lookups[1]?.includeAnchors, true);
      await until(() => Boolean(t.state().alignedAdSegmentsByFile[alignedFileKey(sample.episodeKey, sha256(t.filePath))]));
    } finally {
      t.done();
    }
  });
});

describe('1.0.3 review: stored prices never outlive their fallback schedule (Astra F10, Carbon F3)', () => {
  it('drops a price list saved by 1.0.0-1.0.2 for the current fallback prices', async () => {
    const h = createNotesRuntimeHarness();
    try {
      await h.notesStorage.NotesStorage.loadStoredPreferences();
      h.writeKv(
        NOTES_WALLET_META_KEY,
        JSON.stringify({
          walletTag: null,
          balanceMicros: 0,
          balanceUsd: 0,
          pricing: {
            estPerHourAudioUsd: 0.028,
            estPerHourWithTranscriptUsd: 0.004,
            cacheHitUsd: 0.001,
            searchUsd: 0.0006,
            archiveMicrosPerGbMonth: 30_000,
            archiveUsdPerGbMonth: 0.03,
          },
          lastSyncedAt: null,
        })
      );
      const loaded = await h.notesStorage.NotesStorage.loadWalletState();
      assert.deepEqual(loaded.pricing, DEFAULT_NOTES_PRICING);
    } finally {
      h.cleanup();
    }
  });

  it('keeps a live price list this version saved', async () => {
    const h = createNotesRuntimeHarness();
    try {
      const live = { ...DEFAULT_NOTES_PRICING, estPerHourAudioUsd: 0.09111, archiveUsdPerGbMonth: 0.13 };
      await h.notesStorage.NotesStorage.saveWalletState({ ...EMPTY_NOTES_WALLET, pricing: live });
      const loaded = await h.notesStorage.NotesStorage.loadWalletState();
      assert.equal(loaded.pricing.estPerHourAudioUsd, 0.09111);
      assert.equal(loaded.pricing.archiveUsdPerGbMonth, 0.13);
    } finally {
      h.cleanup();
    }
  });
});

describe('wallet persistence atomicity and disconnect safety (vc7 review fixes)', () => {
  const KEY_A = `pine_${'a'.repeat(64)}`;
  const KEY_B = `pine_${'b'.repeat(64)}`;

  it('SQLite failure during saveWalletState leaves the previous persisted key untouched', async () => {
    const h = createNotesRuntimeHarness();
    try {
      await h.notesStorage.NotesStorage.saveWalletState({
        ...EMPTY_NOTES_WALLET,
        creditKey: KEY_A,
        balanceMicros: 5_000_000,
        balanceUsd: 5,
        lastSyncedAt: 1_700_000_000_000,
      });

      h.setDbRunError(new Error('SQLITE_FULL'));
      await assert.rejects(
        h.notesStorage.NotesStorage.saveWalletState({
          ...EMPTY_NOTES_WALLET,
          creditKey: KEY_B,
          balanceMicros: 2_000_000,
          balanceUsd: 2,
          lastSyncedAt: 1_700_000_001_000,
        }),
        /SQLITE_FULL/
      );
      h.setDbRunError(null);

      // Restarting must still load KEY_A with KEY_A's cached balance, never KEY_B.
      const loaded = await h.notesStorage.NotesStorage.loadWalletState();
      assert.equal(loaded.creditKey, KEY_A);
      assert.equal(loaded.balanceMicros, 5_000_000);
    } finally {
      h.setDbRunError(null);
      h.cleanup();
    }
  });

  it('SecureStore write failure rejects and rolls back fallback when SecureStore still holds the old key, and keeps the old key\'s cached balance', async () => {
    const h = createNotesRuntimeHarness();
    const origSet = h.secureStoreApi.setItemAsync;
    const origDelete = h.secureStoreApi.deleteItemAsync;
    try {
      await h.notesStorage.NotesStorage.saveWalletState({
        ...EMPTY_NOTES_WALLET,
        creditKey: KEY_A,
        balanceMicros: 5_000_000,
        balanceUsd: 5,
        lastSyncedAt: 1_700_000_000_000,
      });

      // Both setItemAsync and deleteItemAsync fail while SecureStore still retains KEY_A.
      h.secureStoreApi.setItemAsync = async () => {
        throw new Error('Keystore locked');
      };
      h.secureStoreApi.deleteItemAsync = async () => {
        throw new Error('Keystore locked');
      };

      await assert.rejects(
        h.notesStorage.NotesStorage.saveWalletState({
          ...EMPTY_NOTES_WALLET,
          creditKey: KEY_B,
          balanceMicros: 2_000_000,
          balanceUsd: 2,
          lastSyncedAt: 1_700_000_001_000,
        }),
        /Keystore locked/
      );

      // Startup loads KEY_A (never KEY_B) with KEY_A's own cached balance (1.0.2 review: Astra F5).
      const loadedAfterFail = await h.notesStorage.NotesStorage.loadWalletState();
      assert.equal(loadedAfterFail.creditKey, KEY_A);
      assert.equal(loadedAfterFail.balanceMicros, 5_000_000);
      assert.equal(loadedAfterFail.lastSyncedAt, 1_700_000_000_000);

      // When deleteItemAsync works, fallback becomes authoritative and startup loads KEY_B cleanly.
      h.secureStoreApi.deleteItemAsync = origDelete;
      await h.notesStorage.NotesStorage.saveWalletState({
        ...EMPTY_NOTES_WALLET,
        creditKey: KEY_B,
        balanceMicros: 2_000_000,
        balanceUsd: 2,
        lastSyncedAt: 1_700_000_002_000,
      });
      const loadedFallback = await h.notesStorage.NotesStorage.loadWalletState();
      assert.equal(loadedFallback.creditKey, KEY_B);
      assert.equal(loadedFallback.balanceMicros, 2_000_000);
    } finally {
      h.secureStoreApi.setItemAsync = origSet;
      h.secureStoreApi.deleteItemAsync = origDelete;
      h.cleanup();
    }
  });

  it('disconnectCreditKey throws without wiping active wallet or archive progress if key deletion fails', async () => {
    const h = createNotesRuntimeHarness();
    const origDelete = h.secureStoreApi.deleteItemAsync;
    try {
      await h.notesStorage.NotesStorage.saveWalletState({
        ...EMPTY_NOTES_WALLET,
        creditKey: KEY_A,
        balanceMicros: 3_000_000,
        balanceUsd: 3,
        lastSyncedAt: 1_700_000_000_000,
      });
      const store = h.notesService.usePineNotesStore;
      await store.getState().initializeNotes();
      assert.equal(store.getState().wallet.creditKey, KEY_A);
      const clearsBefore = h.pineStoreState.archiveProgressClears;

      h.secureStoreApi.deleteItemAsync = async () => {
        throw new Error('Keystore delete failed');
      };
      await assert.rejects(store.getState().disconnectCreditKey(), /Keystore delete failed/);

      // Active wallet stayed intact and archive progress was NOT wiped.
      assert.equal(store.getState().wallet.creditKey, KEY_A);
      assert.equal(h.pineStoreState.archiveProgressClears, clearsBefore);
      assert.equal(await h.notesStorage.loadPersistedCreditKey(), KEY_A);

      // Once delete succeeds, disconnect clears disk and store cleanly.
      h.secureStoreApi.deleteItemAsync = origDelete;
      await store.getState().disconnectCreditKey();
      assert.equal(store.getState().wallet.creditKey, null);
      assert.equal(await h.notesStorage.loadPersistedCreditKey(), null);
      assert.ok(h.pineStoreState.archiveProgressClears > clearsBefore);
    } finally {
      h.secureStoreApi.deleteItemAsync = origDelete;
      h.cleanup();
    }
  });
});

describe('1.0.2 review: the recovery key survives every save, and goes only when removed', { timeout: 10_000 }, () => {
  const KEY_A = `pine_${'a'.repeat(64)}`;
  const KEY_B = `pine_${'b'.repeat(64)}`;
  const walletOf = (creditKey: string | null, balanceMicros = 3_000_000): NotesWalletState => ({
    ...EMPTY_NOTES_WALLET,
    pricing: DEFAULT_NOTES_PRICING,
    creditKey,
    balanceMicros,
    balanceUsd: balanceMicros / 1_000_000,
    lastSyncedAt: creditKey ? 1_700_000_000_000 : null,
  });
  const locked = async () => {
    throw new Error('Keychain locked');
  };
  /** The Documents copy as the next launch reads it, or null when there is none. */
  const fallbackKeyOf = (h: ReturnType<typeof createNotesRuntimeHarness>): string | null => {
    const file = path.join(h.docsDir, 'pine_notes_credit_key_v1.json');
    if (!fs.existsSync(file)) return null;
    const raw = fs.readFileSync(file, 'utf8');
    return raw ? ((JSON.parse(raw) as { creditKey?: string }).creditKey ?? null) : null;
  };
  /** A promise and the function that settles it. */
  const gate = () => {
    let open: () => void = () => {};
    const opened = new Promise<void>((resolve) => (open = resolve));
    return { opened, open };
  };
  const flushAll = async () => {
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };

  it('an ordinary balance save never touches SecureStore or the Documents copy (Astra F2, F3)', async () => {
    const h = createNotesRuntimeHarness();
    try {
      await h.notesStorage.NotesStorage.saveWalletState(walletOf(KEY_A));
      const calls: string[] = [];
      h.secureStoreApi.setItemAsync = async () => {
        calls.push('set');
      };
      h.secureStoreApi.deleteItemAsync = async () => {
        calls.push('delete');
      };
      h.setBeforeWriteHook(() => calls.push('file write'));
      await h.notesStorage.NotesStorage.saveWalletState(walletOf(KEY_A, 2_500_000));
      assert.deepEqual(calls, []);
      assert.equal((await h.notesStorage.NotesStorage.loadWalletState()).balanceMicros, 2_500_000);
    } finally {
      h.cleanup();
    }
  });

  it('a refused SecureStore write never deletes the copy SecureStore holds of the same key (Astra F3)', async () => {
    const h = createNotesRuntimeHarness();
    try {
      await h.notesStorage.savePersistedCreditKey(KEY_A);
      h.secureStoreApi.setItemAsync = locked;
      await h.notesStorage.savePersistedCreditKey(KEY_A).catch(() => {});
      assert.equal(h.secureStore.get('pine_notes_credit_key_v1'), KEY_A);
      assert.equal(fallbackKeyOf(h), KEY_A);
    } finally {
      h.cleanup();
    }
  });

  it('a failed Documents write keeps the previous copy whole (Astra F3)', async () => {
    const h = createNotesRuntimeHarness();
    try {
      // SecureStore never works here (a ROM without a keystore): the Documents copy is the only one.
      h.secureStoreApi.getItemAsync = locked;
      h.secureStoreApi.setItemAsync = locked;
      h.secureStoreApi.deleteItemAsync = locked;
      await h.notesStorage.savePersistedCreditKey(KEY_A);
      h.setBeforeWriteHook(() => {
        throw new Error('disk full');
      });
      await assert.rejects(h.notesStorage.savePersistedCreditKey(KEY_B));
      h.setBeforeWriteHook(null);
      assert.equal(fallbackKeyOf(h), KEY_A);
      assert.equal(await h.notesStorage.loadPersistedCreditKey(), KEY_A);
    } finally {
      h.cleanup();
    }
  });

  it('an older wallet save never lands after a newer key change (Astra F2, Carbon F3)', async () => {
    const h = createNotesRuntimeHarness();
    try {
      await h.notesStorage.NotesStorage.saveWalletState(walletOf(KEY_A));
      // A's write is slow and then refused; B's goes through at once.
      const slowA = gate();
      h.secureStoreApi.setItemAsync = async (key: string, value: string) => {
        if (value === KEY_A) {
          await slowA.opened;
          throw new Error('Keychain locked');
        }
        h.secureStore.set(key, value);
      };
      const older = h.notesStorage.NotesStorage.saveWalletState(walletOf(KEY_A, 2_000_000));
      const newer = h.notesStorage.NotesStorage.saveWalletState(walletOf(KEY_B, 9_000_000));
      await flushAll();
      slowA.open();
      await Promise.allSettled([older, newer]);
      const next = h.relaunch();
      assert.equal(await next.notesStorage.loadPersistedCreditKey(), KEY_B);
    } finally {
      h.cleanup();
    }
  });

  it('a launch that cannot read SecureStore never removes or replaces the key through the Documents copy alone (Astra F4, Neon F2, Carbon F2)', async () => {
    const h = createNotesRuntimeHarness();
    const origGet = h.secureStoreApi.getItemAsync;
    try {
      await h.notesStorage.NotesStorage.saveWalletState(walletOf(KEY_A));
      // The next launch comes before the first unlock: SecureStore refuses everything.
      const next = h.relaunch();
      h.secureStoreApi.getItemAsync = locked;
      h.secureStoreApi.setItemAsync = locked;
      h.secureStoreApi.deleteItemAsync = locked;
      assert.equal(await next.notesStorage.loadPersistedCreditKey(), KEY_A);
      await assert.rejects(next.notesStorage.NotesStorage.saveWalletState(walletOf(null), { clearKey: true }));
      await assert.rejects(next.notesStorage.savePersistedCreditKey(KEY_B));
      // Unlocked again: A is still the key, in both copies.
      h.secureStoreApi.getItemAsync = origGet;
      assert.equal(await next.notesStorage.loadPersistedCreditKey(), KEY_A);
      assert.equal(fallbackKeyOf(h), KEY_A);
    } finally {
      h.cleanup();
    }
  });

  it('a device whose SecureStore never worked keeps the Documents copy as the key', async () => {
    const h = createNotesRuntimeHarness();
    try {
      h.secureStoreApi.getItemAsync = locked;
      h.secureStoreApi.setItemAsync = locked;
      h.secureStoreApi.deleteItemAsync = locked;
      await h.notesStorage.savePersistedCreditKey(KEY_A);
      await h.notesStorage.savePersistedCreditKey(KEY_B);
      const next = h.relaunch();
      assert.equal(await next.notesStorage.loadPersistedCreditKey(), KEY_B);
      await next.notesStorage.NotesStorage.saveWalletState(walletOf(null), { clearKey: true });
      assert.equal(await next.notesStorage.loadPersistedCreditKey(), null);
    } finally {
      h.cleanup();
    }
  });

  it('a failed removal keeps the cached balance and the Documents copy (Neon F3, GLM F2)', async () => {
    const h = createNotesRuntimeHarness();
    try {
      await h.notesStorage.NotesStorage.saveWalletState(walletOf(KEY_A));
      h.secureStoreApi.deleteItemAsync = async () => {
        throw new Error('Keystore delete failed');
      };
      await assert.rejects(h.notesStorage.NotesStorage.saveWalletState(walletOf(null), { clearKey: true }));
      assert.equal(fallbackKeyOf(h), KEY_A);
      const next = h.relaunch();
      const loaded = await next.notesStorage.NotesStorage.loadWalletState();
      assert.deepEqual([loaded.creditKey, loaded.balanceMicros, loaded.lastSyncedAt], [KEY_A, 3_000_000, 1_700_000_000_000]);
    } finally {
      h.cleanup();
    }
  });

  it('a removal never lets a top-up result that lands meanwhile bring the key back (DeepSeek F1)', async () => {
    const h = createNotesRuntimeHarness();
    try {
      await h.notesStorage.NotesStorage.saveWalletState(walletOf(KEY_A));
      const store = h.notesService.usePineNotesStore;
      await store.getState().initializeNotes();
      assert.equal(store.getState().wallet.creditKey, KEY_A);
      // The removal is still in flight when the top-up result for A arrives; its save is slow.
      const removal = gate();
      const slowSave = gate();
      const origDelete = h.secureStoreApi.deleteItemAsync;
      const origSet = h.secureStoreApi.setItemAsync;
      h.secureStoreApi.deleteItemAsync = async (key: string) => {
        await removal.opened;
        await origDelete(key);
      };
      h.secureStoreApi.setItemAsync = async (key: string, value: string) => {
        await slowSave.opened;
        await origSet(key, value);
      };
      const disconnect = store.getState().disconnectCreditKey();
      await flushAll();
      const topup = store.getState().applyTopupResult({ creditKey: KEY_A, balanceMicros: 7_000_000 });
      await flushAll();
      removal.open();
      await disconnect;
      slowSave.open();
      await topup.catch(() => {});
      assert.equal(store.getState().wallet.creditKey, null);
      const next = h.relaunch();
      assert.equal(await next.notesStorage.loadPersistedCreditKey(), null);
    } finally {
      h.cleanup();
    }
  });

  it('a clip export answered after its key was removed never saves that key again (Astra F1)', async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    try {
      await h.notesStorage.NotesStorage.saveWalletState(walletOf(KEY_A));
      const store = h.notesService.usePineNotesStore;
      await store.getState().initializeNotes();
      let answerClip: (res: Response) => void = () => {};
      globalThis.fetch = (async (url: string) => {
        if (String(url).endsWith('/clip')) return new Promise<Response>((resolve) => (answerClip = resolve));
        throw new TypeError('Network request failed');
      }) as typeof fetch;
      const removal = gate();
      const slowSave = gate();
      const origDelete = h.secureStoreApi.deleteItemAsync;
      const origSet = h.secureStoreApi.setItemAsync;
      h.secureStoreApi.deleteItemAsync = async (key: string) => {
        await removal.opened;
        await origDelete(key);
      };
      h.secureStoreApi.setItemAsync = async (key: string, value: string) => {
        await slowSave.opened;
        await origSet(key, value);
      };
      const note = makeSampleNote({ mediaUrl: 'https://cdn.example.com/clip-ep.mp3', durationSec: 1800 });
      const clip = h.notesService.exportAudioClipMp3(note, { title: 'Quote', startSec: 10, endSec: 40 }).catch((err: Error) => err);
      await flushAll();
      const disconnect = store.getState().disconnectCreditKey();
      await flushAll();
      answerClip(new Response(JSON.stringify({ balanceMicros: 0 }), { status: 402 }));
      await flushAll();
      removal.open();
      await disconnect;
      slowSave.open();
      assert.match(String(((await clip) as Error).message), /Out of Notes & Transcripts credits/);
      assert.equal(store.getState().wallet.creditKey, null);
      const next = h.relaunch();
      assert.equal(await next.notesStorage.loadPersistedCreditKey(), null);
    } finally {
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });
});

describe('1.0.2 review round 2: credits reach only the key in use, and a removed key stays removed', { timeout: 10_000 }, () => {
  const KEY_A = `pine_${'a'.repeat(64)}`;
  const KEY_B = `pine_${'b'.repeat(64)}`;
  const INVOICE = 'inv_round2_topup';
  const SETTLED = { status: 'Settled', settled: true, credited: true, balanceMicros: 7_000_000, balanceUsd: 7 };
  type Harness = ReturnType<typeof createNotesRuntimeHarness>;
  const walletOf = (creditKey: string | null, balanceMicros = 3_000_000): NotesWalletState => ({
    ...EMPTY_NOTES_WALLET,
    pricing: DEFAULT_NOTES_PRICING,
    creditKey,
    balanceMicros,
    balanceUsd: balanceMicros / 1_000_000,
    lastSyncedAt: creditKey ? 1_700_000_000_000 : null,
  });
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const offline = (async () => {
    throw new TypeError('Network request failed');
  }) as unknown as typeof fetch;
  /** The server: every top-up invoice is paid, every key holds `balanceMicros`; nothing else answers. */
  const paidServer = (balanceMicros = 2_000_000) =>
    (async (url: string) => {
      if (String(url).includes('/topup/status/')) return json(SETTLED);
      if (String(url).endsWith('/wallet/balance')) {
        return json({ balanceMicros, balanceUsd: balanceMicros / 1_000_000, pricing: DEFAULT_NOTES_PRICING });
      }
      throw new TypeError('Network request failed');
    }) as unknown as typeof fetch;
  const gate = () => {
    let open: () => void = () => {};
    const opened = new Promise<void>((resolve) => (open = resolve));
    return { opened, open };
  };
  const flushAll = async () => {
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  type PendingRecord = Record<string, unknown> & { invoiceId: string; expiresAtMs: number };
  const pendingRecords = async (h: Harness) => (await h.notesStorage.NotesStorage.loadPendingTopups()) as PendingRecord[];
  const pendingIds = async (h: Harness) => (await pendingRecords(h)).map((r) => r.invoiceId);

  /** A launch with key A in use, offline, and then a top-up for A waiting to be paid. */
  async function launchWithPendingTopup(h: Harness) {
    await h.notesStorage.NotesStorage.saveWalletState(walletOf(KEY_A));
    const store = h.notesService.usePineNotesStore;
    await store.getState().initializeNotes();
    await flushAll();
    await h.notesStorage.NotesStorage.upsertPendingTopup({
      invoiceId: INVOICE,
      creditKey: KEY_A,
      amountUsd: 5,
      amountSats: 5000,
      bolt11: 'lnbc1test',
      checkoutLink: null,
      expiresAtMs: Date.now() + 600_000,
      createdAt: Date.now(),
    });
    return store;
  }

  async function withServer(run: (h: Harness) => Promise<void>): Promise<void> {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    globalThis.fetch = offline;
    try {
      assert.equal(h.walletEpoch.current(), 0, 'a fresh harness must start with its own wallet epoch');
      await run(h);
    } finally {
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  }

  it('a top-up that settles after its key was removed never brings the key back, and its record goes (Astra F4, Carbon F1, GLM F1, DeepSeek F3; round 3: Neon F1, Carbon F2, Astra F6, GLM F1)', () =>
    withServer(async (h) => {
      const store = await launchWithPendingTopup(h);
      await store.getState().disconnectCreditKey();
      globalThis.fetch = paidServer();
      assert.deepEqual(await store.getState().reconcilePendingTopups(), { settledCount: 0, processingIds: [] });
      assert.equal(store.getState().wallet.creditKey, null);
      // The server keeps the credits on A: nothing applied or logged here, and nothing polled again.
      assert.deepEqual(await pendingIds(h), []);
      assert.deepEqual(await h.notesStorage.NotesStorage.loadTopups(), []);
      assert.equal(await h.relaunch().notesStorage.loadPersistedCreditKey(), null);
    }));

  it('the paywall\'s result for a removed key credits nothing, and its record goes (Carbon F1, Neon F2; round 3)', () =>
    withServer(async (h) => {
      const store = await launchWithPendingTopup(h);
      await store.getState().disconnectCreditKey();
      // What the paywall passes on when the invoice it shows is paid.
      const outcome = await store.getState().applyTopupResult({ creditKey: KEY_A, balanceMicros: 7_000_000 });
      assert.equal(store.getState().wallet.creditKey, null);
      assert.equal(outcome.applied, false);
      const settled = await store.getState().settleTopupInvoice({ invoiceId: INVOICE, creditKey: KEY_A, amountUsd: 5 }, SETTLED);
      assert.equal(settled.applied, false);
      assert.deepEqual(await pendingIds(h), []);
      assert.equal(await h.relaunch().notesStorage.loadPersistedCreditKey(), null);
    }));

  it('restoring the removed key credits a top-up paid while it was away, before the restore answers (round 3: Carbon F3)', () =>
    withServer(async (h) => {
      // Removed offline: its invoice was never polled, and the server credits a paid one only when polled.
      const store = await launchWithPendingTopup(h);
      await store.getState().disconnectCreditKey();
      globalThis.fetch = paidServer();
      const restored = await store.getState().restoreCreditKey(KEY_A);
      assert.equal(restored.balanceMicros, 7_000_000);
      assert.equal(store.getState().wallet.balanceMicros, 7_000_000);
      assert.deepEqual(await pendingIds(h), []);
      assert.deepEqual((await h.notesStorage.NotesStorage.loadTopups()).map((t) => t.id), [`ln:${INVOICE}`]);
    }));

  it('a settlement that lands while a removal saves credits nothing, and its record goes (Astra F5; round 3)', () =>
    withServer(async (h) => {
      const store = await launchWithPendingTopup(h);
      globalThis.fetch = paidServer();
      const removal = gate();
      const origDelete = h.secureStoreApi.deleteItemAsync;
      h.secureStoreApi.deleteItemAsync = async (key: string) => {
        await removal.opened;
        await origDelete(key);
      };
      const disconnect = store.getState().disconnectCreditKey();
      await flushAll();
      const reconcile = store.getState().reconcilePendingTopups();
      await flushAll();
      removal.open();
      await disconnect;
      assert.deepEqual(await reconcile, { settledCount: 0, processingIds: [] });
      assert.equal(store.getState().wallet.creditKey, null);
      assert.deepEqual(await pendingIds(h), []);
    }));

  it('a settlement that lands while a restore of another key saves credits nothing, and its record goes (Astra F5; round 3)', () =>
    withServer(async (h) => {
      const store = await launchWithPendingTopup(h);
      globalThis.fetch = paidServer();
      const slowSave = gate();
      const origSet = h.secureStoreApi.setItemAsync;
      h.secureStoreApi.setItemAsync = async (key: string, value: string) => {
        if (value === KEY_B) await slowSave.opened;
        await origSet(key, value);
      };
      const restore = store.getState().restoreCreditKey(KEY_B);
      await flushAll();
      const reconcile = store.getState().reconcilePendingTopups();
      await flushAll();
      slowSave.open();
      await restore;
      assert.deepEqual(await reconcile, { settledCount: 0, processingIds: [] });
      const wallet = store.getState().wallet;
      assert.deepEqual([wallet.creditKey, wallet.balanceMicros], [KEY_B, 2_000_000]);
      assert.deepEqual(await pendingIds(h), []);
    }));

  it('a Google Play install offers store packs and still credits a paid Lightning invoice', () =>
    withServer(async (h) => {
      h.pineStoreState.googlePlayInstall = true;
      const play = { ...h, ...h.relaunch() };
      const store = await launchWithPendingTopup(play);
      const { appStoreCredits } = play.notesService as unknown as {
        appStoreCredits: { enabled: boolean; provider: string };
      };
      assert.deepEqual([appStoreCredits.enabled, appStoreCredits.provider], [true, 'google_play']);
      globalThis.fetch = paidServer();
      assert.deepEqual(await store.getState().reconcilePendingTopups(), { settledCount: 1, processingIds: [] });
      assert.equal(store.getState().wallet.balanceMicros, 7_000_000);
      assert.deepEqual(await pendingIds(play), []);
    }));

  it('a paid top-up and a store purchase still credit the key in use', () =>
    withServer(async (h) => {
      const store = await launchWithPendingTopup(h);
      globalThis.fetch = paidServer();
      assert.deepEqual(await store.getState().reconcilePendingTopups(), { settledCount: 1, processingIds: [] });
      assert.equal(store.getState().wallet.balanceMicros, 7_000_000);
      assert.deepEqual(await pendingIds(h), []);
      // A store purchase arrives as `appStoreCredits` passes it on: its key, and the balance.
      const purchase = await store
        .getState()
        .applyTopupResult({ creditKey: KEY_A, balanceMicros: 9_000_000, balanceUsd: 9, creditedMicros: 2_000_000 });
      assert.equal(purchase.applied, true);
      const loaded = await h.relaunch().notesStorage.NotesStorage.loadWalletState();
      assert.deepEqual([loaded.creditKey, loaded.balanceMicros], [KEY_A, 9_000_000]);
    }));

  it("an offline backup key starts unchecked at zero, never with the old key's balance (Astra F6, Neon F3, Carbon F3)", () =>
    withServer(async (h) => {
      await h.notesStorage.NotesStorage.saveWalletState(walletOf(KEY_A, 0));
      const store = h.notesService.usePineNotesStore;
      await store.getState().initializeNotes();
      await flushAll();
      assert.equal(await store.getState().adoptBackupCreditKey(KEY_B), 'unverified');
      const wallet = store.getState().wallet;
      assert.deepEqual(
        [wallet.creditKey, wallet.balanceMicros, wallet.balanceUsd, wallet.lastSyncedAt],
        [KEY_B, 0, 0, null]
      );
      assert.deepEqual(wallet.pricing, DEFAULT_NOTES_PRICING);
      assert.equal(keyReplacementRisk(wallet, false), 'unknown_balance');
      const loaded = await h.relaunch().notesStorage.NotesStorage.loadWalletState();
      assert.deepEqual([loaded.creditKey, loaded.balanceMicros, loaded.lastSyncedAt], [KEY_B, 0, null]);
    }));

  it('the paywall resumes only an invoice of the key in use, never a record without a key (round 3: Carbon F2)', () => {
    const now = 1_700_000_000_000;
    const invoice = (invoiceId: string, creditKey?: string) => ({
      invoiceId,
      creditKey,
      expiresAtMs: now + 60_000,
      createdAt: now,
    });
    const pending = [invoice('inv_removed', KEY_A), invoice('inv_legacy'), invoice('inv_live', KEY_B)];
    // A record from before keys were recorded may be a removed key's: paying it could credit that key.
    assert.equal(pendingTopupToResume(pending, KEY_B, now)?.invoiceId, 'inv_live');
    assert.equal(pendingTopupToResume([pending[0], pending[1]], KEY_B, now), undefined);
    assert.equal(pendingTopupToResume(pending, null, now), undefined, 'no key in use: no invoice of a removed key');
    assert.equal(pendingTopupToResume([pending[2]], KEY_B, now + 60_001), undefined, 'expired');
  });

  /** Runs `run` with `Date.now` moved forward by `clock.ms`. */
  async function withClock(run: (clock: { ms: number }) => Promise<void>): Promise<void> {
    const realNow = Date.now;
    const clock = { ms: 0 };
    Date.now = () => realNow() + clock.ms;
    try {
      await run(clock);
    } finally {
      Date.now = realNow;
    }
  }

  /** The server answers every top-up poll with `status`, and counts the polls by the key they send. */
  const statusServer = (status: () => string, polls: string[]) =>
    (async (url: string, init?: { headers?: Record<string, string> }) => {
      if (!String(url).includes('/topup/status/')) throw new TypeError('Network request failed');
      polls.push(String(init?.headers?.Authorization ?? init?.headers?.authorization ?? ''));
      return json({ status: status(), settled: false, credited: false });
    }) as unknown as typeof fetch;

  it("a removed key's open invoice is polled with its own key until it is final, then its record goes (round 3: Neon F1, Carbon F2, Astra F6, GLM F1)", () =>
    withServer((h) =>
      withClock(async (clock) => {
        const store = await launchWithPendingTopup(h);
        await store.getState().disconnectCreditKey();
        const polls: string[] = [];
        let status = 'New';
        globalThis.fetch = statusServer(() => status, polls);
        await store.getState().reconcilePendingTopups();
        assert.deepEqual(await pendingIds(h), [INVOICE], 'still payable');
        // Expired a moment ago: a payment in flight may still settle it.
        clock.ms += 600_000 + 1_000;
        status = 'Expired';
        await store.getState().reconcilePendingTopups();
        assert.deepEqual(await pendingIds(h), [INVOICE], 'inside the settle grace');
        clock.ms += 5 * 60_000;
        await store.getState().reconcilePendingTopups();
        assert.deepEqual(await pendingIds(h), [], 'final');
        assert.equal(polls.length, 3);
        assert.ok(polls.every((auth) => auth.includes(KEY_A)), "polled with the invoice's own key");
        assert.equal(store.getState().wallet.creditKey, null);
      })
    ));

  it("a removed key's invoice the server never answers goes once its expiry and the grace have passed (round 3)", () =>
    withServer((h) =>
      withClock(async (clock) => {
        const store = await launchWithPendingTopup(h);
        await store.getState().disconnectCreditKey();
        clock.ms += 600_000 + PENDING_TOPUP_EXPIRY_GRACE_MS - 60_000;
        await store.getState().reconcilePendingTopups();
        assert.deepEqual(await pendingIds(h), [INVOICE], 'a payment made just before expiry is still credited when polled');
        clock.ms += 120_000;
        await store.getState().reconcilePendingTopups();
        assert.deepEqual(await pendingIds(h), []);
      })
    ));

  it('the key in use keeps an unanswered record past the grace: its credits land only when polled', () =>
    withServer((h) =>
      withClock(async (clock) => {
        const store = await launchWithPendingTopup(h);
        clock.ms += 600_000 + PENDING_TOPUP_EXPIRY_GRACE_MS + 60_000;
        await store.getState().reconcilePendingTopups();
        assert.deepEqual(await pendingIds(h), [INVOICE]);
      })
    ));

  it('two settlements of one invoice without a server balance never count it twice (round 3: Carbon F4, Astra F5)', () =>
    withServer(async (h) => {
      const store = await launchWithPendingTopup(h);
      const unbalanced = { status: 'Settled', settled: true, credited: true };
      globalThis.fetch = (async (url: string) => {
        if (String(url).includes('/topup/status/')) return json(unbalanced);
        if (String(url).endsWith('/wallet/balance')) {
          return json({ balanceMicros: 8_500_000, balanceUsd: 8.5, pricing: DEFAULT_NOTES_PRICING });
        }
        throw new TypeError('Network request failed');
      }) as unknown as typeof fetch;
      // The paywall's poll and a foreground reconcile both see the invoice paid.
      const invoice = { invoiceId: INVOICE, creditKey: KEY_A, amountUsd: 5 };
      const outcomes = await Promise.all([
        store.getState().settleTopupInvoice(invoice, unbalanced),
        store.getState().settleTopupInvoice(invoice, unbalanced),
      ]);
      await flushAll();
      assert.deepEqual(outcomes.map((o) => o.applied), [true, true]);
      // Nothing added here: the balance is the server's for the key in use.
      assert.equal(store.getState().wallet.balanceMicros, 8_500_000);
      assert.deepEqual((await h.notesStorage.NotesStorage.loadTopups()).map((t) => t.id), [`ln:${INVOICE}`]);
      assert.deepEqual(await pendingIds(h), []);
    }));

  it("the credits sheet keeps a just-expired invoice's record through its settle grace, as the launch check does (round 4: Neon F3, Carbon F1)", () =>
    withServer((h) =>
      withClock(async (clock) => {
        await launchWithPendingTopup(h);
        const [record] = await pendingRecords(h);
        const { dropUnpaidTopup } = h.notesService;
        assert.equal(await dropUnpaidTopup(record, 'New'), false);
        // Paid a moment before it expired: the payment may still settle, and only a poll credits it.
        clock.ms += 600_000 + 1_000;
        assert.equal(await dropUnpaidTopup(record, 'Expired'), false);
        assert.deepEqual(await pendingIds(h), [INVOICE]);
        clock.ms += 5 * 60_000;
        assert.equal(await dropUnpaidTopup(record, 'Expired'), true);
        assert.deepEqual(await pendingIds(h), []);
        await h.notesStorage.NotesStorage.upsertPendingTopup({ ...record, expiresAtMs: Date.now() + 600_000 });
        assert.equal(await dropUnpaidTopup(record, 'Invalid'), true);
        assert.deepEqual(await pendingIds(h), []);
      })
    ));

  it('a settlement without a server balance is not applied when its key leaves use during the balance refresh (round 4: Neon F5, Carbon F4)', () =>
    withServer(async (h) => {
      const store = await launchWithPendingTopup(h);
      const balance = gate();
      globalThis.fetch = (async (url: string) => {
        if (!String(url).endsWith('/wallet/balance')) throw new TypeError('Network request failed');
        await balance.opened;
        return json({ balanceMicros: 8_500_000, balanceUsd: 8.5, pricing: DEFAULT_NOTES_PRICING });
      }) as unknown as typeof fetch;
      const unbalanced = { status: 'Settled', settled: true, credited: true };
      const settling = store.getState().settleTopupInvoice({ invoiceId: INVOICE, creditKey: KEY_A, amountUsd: 5 }, unbalanced);
      await flushAll();
      await store.getState().disconnectCreditKey();
      balance.open();
      const outcome = await settling;
      assert.equal(outcome.applied, false);
      assert.equal(outcome.wallet.creditKey, null);
    }));

  it('a restore waits for a reconcile that began before it, and answers with what that credited (round 4: Neon F6, Carbon F5)', () =>
    withServer(async (h) => {
      const store = await launchWithPendingTopup(h);
      await store.getState().disconnectCreditKey();
      const poll = gate();
      let serverBalance = 2_000_000;
      globalThis.fetch = (async (url: string) => {
        if (String(url).includes('/topup/status/')) {
          await poll.opened;
          serverBalance = 7_000_000;
          return json(SETTLED);
        }
        if (String(url).endsWith('/wallet/balance')) {
          return json({ balanceMicros: serverBalance, balanceUsd: serverBalance / 1_000_000, pricing: DEFAULT_NOTES_PRICING });
        }
        throw new TypeError('Network request failed');
      }) as unknown as typeof fetch;
      // The sheet opened while the key was away: its reconcile polls A's invoice, slowly.
      const earlier = store.getState().reconcilePendingTopups();
      await flushAll();
      const restore = store.getState().restoreCreditKey(KEY_A);
      await flushAll();
      poll.open();
      const restored = await restore;
      await earlier;
      assert.equal(restored.balanceMicros, 7_000_000);
      assert.equal(store.getState().wallet.balanceMicros, 7_000_000);
    }));

  it('a restore reads the balance again when its top-up settled while the restore ran (round 4: Neon F6, Carbon F5)', () =>
    withServer(async (h) => {
      const store = await launchWithPendingTopup(h);
      await store.getState().disconnectCreditKey();
      let serverBalance = 2_000_000;
      const poll = gate();
      const balance = gate();
      globalThis.fetch = (async (url: string) => {
        if (String(url).includes('/topup/status/')) {
          await poll.opened;
          serverBalance = 7_000_000;
          return json(SETTLED);
        }
        if (String(url).endsWith('/wallet/balance')) {
          // Read when asked, answered later.
          const balanceMicros = serverBalance;
          await balance.opened;
          return json({ balanceMicros, balanceUsd: balanceMicros / 1_000_000, pricing: DEFAULT_NOTES_PRICING });
        }
        throw new TypeError('Network request failed');
      }) as unknown as typeof fetch;
      const earlier = store.getState().reconcilePendingTopups();
      await flushAll();
      const restore = store.getState().restoreCreditKey(KEY_A);
      await flushAll();
      // The server credits A after it read A's balance for the restore, and before A is in use.
      poll.open();
      await earlier;
      balance.open();
      const restored = await restore;
      assert.equal(restored.balanceMicros, 7_000_000);
      assert.equal(store.getState().wallet.balanceMicros, 7_000_000);
    }));

  /** The wallet of key A in use with a checked balance of `balanceMicros`, and no saved invoice. */
  async function launchWithKey(h: Harness, balanceMicros: number) {
    await h.notesStorage.NotesStorage.saveWalletState(walletOf(KEY_A, balanceMicros));
    const store = h.notesService.usePineNotesStore;
    await store.getState().initializeNotes();
    await flushAll();
    return store;
  }

  /** A relaunch with a saved invoice of key A, before startup has read the wallet. */
  async function relaunchBeforeStartup(h: Harness) {
    await launchWithPendingTopup(h);
    const next = { ...h, ...h.relaunch() };
    return { next, store: next.notesService.usePineNotesStore };
  }

  it('a reconcile asked for before startup read the key credits and logs the paid invoice (build 14: Carbon F1)', { timeout: 5_000 }, () =>
    withServer(async (h) => {
      const { next, store } = await relaunchBeforeStartup(h);
      globalThis.fetch = paidServer(7_000_000);
      assert.equal(store.getState().initialized, false);
      // The sheet and a foreground event both ask; startup's own reconcile runs inside.
      const found = await Promise.all([
        store.getState().reconcilePendingTopups(),
        store.getState().reconcilePendingTopups(),
      ]);
      assert.deepEqual(found.map((f) => f.settledCount), [1, 1]);
      await flushAll();
      assert.equal(store.getState().wallet.balanceMicros, 7_000_000);
      assert.deepEqual((await next.notesStorage.NotesStorage.loadTopups()).map((t) => t.id), [`ln:${INVOICE}`]);
      assert.deepEqual(await pendingIds(next), []);
    }));

  /** The restore stopped to ask, and named what is at stake. */
  function asksAbout(err: unknown, expected: { balance?: boolean; pendingIds?: string[] }): true {
    const { name, risk } = err as { name: string; risk: ReplacementRisk };
    assert.equal(name, 'KeyReplacementError');
    if (expected.balance) assert.ok(risk.balanceMicros > 0);
    if (expected.pendingIds) assert.deepEqual(risk.pendingIds, expected.pendingIds);
    return true;
  }

  const newKeyServer = (async (url: string) => {
    if (String(url).endsWith('/wallet/create')) return json({ creditKey: KEY_B, balanceMicros: 0, pricing: DEFAULT_NOTES_PRICING });
    if (String(url).endsWith('/wallet/balance')) return json({ balanceMicros: 0, pricing: DEFAULT_NOTES_PRICING });
    throw new TypeError('Network request failed');
  }) as unknown as typeof fetch;

  for (const broken of ['the wallet row', 'SecureStore'] as const) {
    it(`no key is made, restored or removed while ${broken} cannot be read (review round 1: Carbon F1, F2; Neon F1)`, { timeout: 10_000 }, () =>
      withServer(async (h) => {
        await launchWithKey(h, 7_000_000);
        const next = { ...h, ...h.relaunch() };
        const store = next.notesService.usePineNotesStore;
        globalThis.fetch = newKeyServer;
        const storage = next.notesStorage.NotesStorage as unknown as { loadWalletState: () => Promise<NotesWalletState> };
        const load = storage.loadWalletState;
        const read = h.secureStoreApi.getItemAsync;
        if (broken === 'the wallet row') storage.loadWalletState = () => Promise.reject(new Error('disk busy'));
        else {
          h.secureStoreApi.getItemAsync = () => Promise.reject(new Error('locked'));
          fs.unlinkSync(path.join(h.docsDir, 'pine_notes_credit_key_v1.json'));
        }
        const unread = { name: 'WalletUnreadError' };
        await assert.rejects(store.getState().ensureWalletCreated(), unread);
        await assert.rejects(store.getState().restoreCreditKey(KEY_B, null), unread);
        await assert.rejects(store.getState().restoreCreditKey(KEY_B), unread);
        await assert.rejects(store.getState().disconnectCreditKey(), unread);
        assert.equal(await store.getState().adoptBackupCreditKey(KEY_B), 'not_saved');
        await assert.rejects(next.notesService.quoteLightningTopup(5, () => true), unread);
        assert.equal(h.secureStore.get('pine_notes_credit_key_v1'), KEY_A);

        // Try Again, once the storage works: the saved key is found, and a restore asks first.
        globalThis.fetch = offline;
        storage.loadWalletState = load;
        h.secureStoreApi.getItemAsync = read;
        assert.equal(await store.getState().ensureWalletCreated(), KEY_A);
        await assert.rejects(store.getState().restoreCreditKey(KEY_B, null), (err) => asksAbout(err, { balance: true }));
      }));
  }

  it('a device whose SecureStore never works still makes its first key', { timeout: 5_000 }, () =>
    withServer(async (h) => {
      const locked = () => Promise.reject(new Error('no keystore'));
      Object.assign(h.secureStoreApi, { getItemAsync: locked, setItemAsync: locked, deleteItemAsync: locked });
      globalThis.fetch = newKeyServer;
      assert.equal(await h.notesService.usePineNotesStore.getState().ensureWalletCreated(), KEY_B);
    }));

  const SECURE_ITEM = 'pine_notes_credit_key_v1';
  const COPY_FILE = 'pine_notes_credit_key_v1.json';
  const cannotRead = () => Promise.reject(new Error('locked'));

  /** A launch that finds no key: A is in SecureStore alone, which could not be read. `unlock` ends that. */
  async function launchLocked(h: Harness, topups: PendingRecord[] = []) {
    await launchWithKey(h, 7_000_000);
    for (const topup of topups) await h.notesStorage.NotesStorage.upsertPendingTopup(topup);
    fs.unlinkSync(path.join(h.docsDir, COPY_FILE));
    const next = { ...h, ...h.relaunch() };
    const read = h.secureStoreApi.getItemAsync;
    h.secureStoreApi.getItemAsync = cannotRead;
    const store = next.notesService.usePineNotesStore;
    await store.getState().initializeNotes();
    await flushAll();
    assert.deepEqual([store.getState().initialized, store.getState().wallet.creditKey], [true, null]);
    return { next, store, read, unlock: () => (h.secureStoreApi.getItemAsync = read) };
  }

  it('a key that only the second read finds is used, never replaced (review round 2: DeepSeek F1, K3.1 F2)', () =>
    withServer(async (h) => {
      const { store, read } = await launchLocked(h);
      globalThis.fetch = newKeyServer;
      let reads = 0;
      h.secureStoreApi.getItemAsync = (key) => (++reads === 1 ? cannotRead() : read(key));
      assert.equal(await store.getState().ensureWalletCreated(), KEY_A);
      assert.equal(h.secureStore.get(SECURE_ITEM), KEY_A);
    }));

  it('a wallet that fails to load, or loads without the key found, makes no key (review round 2: Neon F3, DeepSeek F1)', () =>
    withServer(async (h) => {
      const { next, store, unlock } = await launchLocked(h);
      globalThis.fetch = newKeyServer;
      unlock();
      const storage = next.notesStorage.NotesStorage as unknown as { loadWalletState: () => Promise<NotesWalletState> };
      const load = storage.loadWalletState;
      for (const broken of [() => Promise.reject(new Error('disk busy')), async () => walletOf(null)]) {
        storage.loadWalletState = broken;
        await assert.rejects(store.getState().ensureWalletCreated(), { name: 'WalletUnreadError' });
        assert.equal(await store.getState().adoptBackupCreditKey(KEY_B), 'not_saved');
      }
      storage.loadWalletState = load;
      assert.equal(await store.getState().ensureWalletCreated(), KEY_A);
    }));

  for (const file of [COPY_FILE, `${COPY_FILE}.prev`]) {
    it(`${file} that cannot be read is unread, with SecureStore known empty (review round 2: K3.1 F1, Carbon F2)`, () =>
      withServer(async (h) => {
        await launchWithKey(h, 7_000_000);
        // The Documents copy is the only one.
        h.secureStore.clear();
        if (file !== COPY_FILE) fs.renameSync(path.join(h.docsDir, COPY_FILE), path.join(h.docsDir, file));
        const next = { ...h, ...h.relaunch() };
        const store = next.notesService.usePineNotesStore;
        globalThis.fetch = newKeyServer;
        h.setBeforeReadHook((p) => {
          if (path.basename(p) === file) throw new Error('I/O error');
        });
        await assert.rejects(store.getState().ensureWalletCreated(), { name: 'WalletUnreadError' });
        await assert.rejects(store.getState().restoreCreditKey(KEY_B, null), { name: 'WalletUnreadError' });
        h.setBeforeReadHook(null);
        assert.equal(await store.getState().ensureWalletCreated(), KEY_A);
      }));
  }

  it('an unreadable main copy is never replaced by an older one set aside (review round 2: K3.1 F1)', () =>
    withServer(async (h) => {
      await launchWithKey(h, 7_000_000);
      h.secureStore.clear();
      fs.writeFileSync(path.join(h.docsDir, `${COPY_FILE}.prev`), JSON.stringify({ creditKey: KEY_B }));
      const next = h.relaunch();
      h.setBeforeReadHook((p) => {
        if (path.basename(p) === COPY_FILE) throw new Error('I/O error');
      });
      assert.equal(await next.notesStorage.loadPersistedCreditKey(), null);
      h.setBeforeReadHook(null);
      assert.equal(await next.notesStorage.loadPersistedCreditKey(), KEY_A);
    }));

  it('a copy with broken content holds no key, so a new one can be made (review round 2: K3.1 F1)', () =>
    withServer(async (h) => {
      await launchWithKey(h, 0);
      h.secureStore.clear();
      fs.writeFileSync(path.join(h.docsDir, COPY_FILE), '{"creditKey":"pine_aa');
      const { notesService } = h.relaunch();
      globalThis.fetch = newKeyServer;
      assert.equal(await notesService.usePineNotesStore.getState().ensureWalletCreated(), KEY_B);
    }));

  it('a backup key never replaces a key this device read late, or one put in use meanwhile (review round 2: Neon F1, Carbon F1, DeepSeek F3)', () =>
    withServer(async (h) => {
      const { store, unlock } = await launchLocked(h);
      globalThis.fetch = newKeyServer;
      const onlyOverNone = (nowKey: string | null) => !nowKey;
      assert.equal(await store.getState().adoptBackupCreditKey(KEY_B, onlyOverNone), 'not_saved');
      unlock();
      assert.equal(await store.getState().adoptBackupCreditKey(KEY_B, onlyOverNone), 'superseded');
      assert.equal(h.secureStore.get(SECURE_ITEM), KEY_A);

      // Credits land on A while the server is asked about B.
      const answer = gate();
      globalThis.fetch = (async (url: string) => {
        if (String(url).endsWith('/wallet/balance')) await answer.opened;
        return newKeyServer(url);
      }) as unknown as typeof fetch;
      const adopting = store.getState().adoptBackupCreditKey(KEY_B, () => true);
      await flushAll();
      await store.getState().applyTopupResult({ creditKey: KEY_A, balanceMicros: 9_000_000 });
      answer.open();
      assert.equal(await adopting, 'superseded');
      assert.equal(store.getState().wallet.creditKey, KEY_A);
    }));

  it('an unread key drops no top-up and keeps its cached balance; unlocked, both come back (review round 2: Neon F2, Carbon F3, F4)', { timeout: 10_000 }, () =>
    withServer(async (h) => {
      const old = Date.now() - 400 * 24 * 60 * 60 * 1000;
      const { next, store, unlock } = await launchLocked(h, [
        { invoiceId: 'inv_old', creditKey: KEY_A, expiresAtMs: old, createdAt: old },
      ]);
      const NONE = { settledCount: 0, processingIds: [] };
      assert.deepEqual(await store.getState().reconcilePendingTopups(), NONE);
      assert.deepEqual(await pendingIds(next), ['inv_old']);
      globalThis.fetch = (async () => json({ status: 'ok', pricing: DEFAULT_NOTES_PRICING })) as unknown as typeof fetch;
      await store.getState().refreshWalletBalance();
      globalThis.fetch = offline;
      unlock();
      await store.getState().refreshWalletBalance();
      assert.deepEqual([store.getState().wallet.creditKey, store.getState().wallet.balanceMicros], [KEY_A, 7_000_000]);
    }));

  it('with no key and storage that works, pricing still refreshes (review round 2: Carbon F4)', () =>
    withServer(async (h) => {
      const store = h.notesService.usePineNotesStore;
      await store.getState().initializeNotes();
      await flushAll();
      const pricing = { ...DEFAULT_NOTES_PRICING, estPerHourAudioUsd: DEFAULT_NOTES_PRICING.estPerHourAudioUsd * 2 };
      globalThis.fetch = (async () => json({ ok: true, status: 'ok', pricing })) as unknown as typeof fetch;
      const wallet = await store.getState().refreshWalletBalance();
      assert.equal(wallet.pricing.estPerHourAudioUsd, pricing.estPerHourAudioUsd);
      assert.ok(wallet.lastSyncedAt);
    }));

  it('a row from before tags with no balance and no sync time is no trace of a key (review round 2: DeepSeek F4)', () =>
    withServer(async (h) => {
      Object.assign(h.secureStoreApi, { getItemAsync: cannotRead, setItemAsync: cannotRead, deleteItemAsync: cannotRead });
      globalThis.fetch = newKeyServer;
      await h.notesStorage.NotesStorage.loadStoredPreferences();
      const row = { balanceMicros: 0, balanceUsd: 0, pricing: DEFAULT_NOTES_PRICING, lastSyncedAt: null as number | null };
      h.writeKv(NOTES_WALLET_META_KEY, JSON.stringify(row));
      const { notesService } = h.relaunch();
      assert.equal(await notesService.usePineNotesStore.getState().ensureWalletCreated(), KEY_B);
    }));

  for (const platform of ['Android', 'iOS'] as const) {
    it(`a synced zero row from before tags, ${platform} (last check: Neon F1)`, () =>
      withServer(async (h) => {
        h.pineStoreState.googlePlayInstall = platform === 'Android';
        const never = { getItemAsync: cannotRead, setItemAsync: cannotRead, deleteItemAsync: cannotRead };
        const { getItemAsync } = h.secureStoreApi;
        Object.assign(h.secureStoreApi, never);
        await h.notesStorage.NotesStorage.loadStoredPreferences();
        const row = (balanceMicros: number) => JSON.stringify({ balanceMicros, balanceUsd: 0, lastSyncedAt: 1_700_000_000_000 });
        const found = () => h.relaunch().notesStorage.findMissedCreditKey();
        const forgetMark = () => h.runSql("DELETE FROM notes_kv WHERE key = 'pine_notes_secure_key_held_v1'");
        // A balance, a row that can't be parsed, or a pending top-up is a trace on both.
        for (const text of [row(1), '{broken']) {
          forgetMark();
          h.writeKv(NOTES_WALLET_META_KEY, text);
          assert.equal(await found(), 'unread', text);
        }
        h.writeKv(NOTES_WALLET_META_KEY, row(0));
        await h.notesStorage.NotesStorage.upsertPendingTopup({ invoiceId: 'inv_1', creditKey: KEY_A, expiresAtMs: 1, createdAt: 1 });
        forgetMark();
        assert.equal(await found(), 'unread', 'pending top-up');
        await h.notesStorage.NotesStorage.removePendingTopup('inv_1');
        forgetMark();
        if (platform === 'Android') {
          assert.equal(await found(), null);
          return;
        }
        // An iPhone before its first unlock: the older build's refresh zeroed the row of a funded key.
        h.secureStore.set(SECURE_ITEM, KEY_A);
        forgetMark();
        const next = h.relaunch();
        const store = next.notesService.usePineNotesStore;
        globalThis.fetch = newKeyServer;
        await assert.rejects(store.getState().ensureWalletCreated(), { name: 'WalletUnreadError' });
        h.secureStoreApi.getItemAsync = getItemAsync;
        assert.equal(await store.getState().ensureWalletCreated(), KEY_A);
      }));
  }

  it('a backup key never replaces a key with credits or a pending top-up (last check: Neon F2)', () =>
    withServer(async (h) => {
      const store = await launchWithKey(h, 0);
      const adopt = () => store.getState().adoptBackupCreditKey(KEY_B, () => true);
      // A refresh shows credits on A while the server is asked about B.
      const answer = gate();
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (!String(url).endsWith('/wallet/balance')) throw new TypeError('Network request failed');
        const forB = JSON.stringify(init?.headers ?? {}).includes(KEY_B);
        if (forB) await answer.opened;
        return json({ balanceMicros: forB ? 0 : 10_000_000, pricing: DEFAULT_NOTES_PRICING });
      }) as unknown as typeof fetch;
      const adopting = adopt();
      await flushAll();
      await store.getState().refreshWalletBalance();
      assert.equal(store.getState().wallet.balanceMicros, 10_000_000);
      answer.open();
      assert.equal(await adopting, 'superseded');
      // Credited before the adoption began.
      assert.equal(await adopt(), 'superseded');

      globalThis.fetch = newKeyServer;
      await store.getState().refreshWalletBalance();
      assert.equal(store.getState().wallet.balanceMicros, 0);
      const storage = h.notesStorage.NotesStorage as unknown as { loadPendingTopups: () => Promise<unknown[]> };
      const load = storage.loadPendingTopups;
      storage.loadPendingTopups = () => Promise.reject(new Error('disk busy'));
      assert.equal(await adopt(), 'not_saved');
      storage.loadPendingTopups = load;
      const soon = Date.now() + 60_000;
      await h.notesStorage.NotesStorage.upsertPendingTopup({ invoiceId: 'inv_1', creditKey: KEY_A, expiresAtMs: soon, createdAt: soon });
      assert.equal(await adopt(), 'superseded');
      assert.equal(store.getState().wallet.creditKey, KEY_A);
      await h.notesStorage.NotesStorage.removePendingTopup('inv_1');
      assert.equal(await adopt(), 'verified');
    }));

  it('a Documents copy that cannot be read is never overwritten or deleted (last check: Carbon F1)', () =>
    withServer(async (h) => {
      const copy = path.join(h.docsDir, COPY_FILE);
      const holdB = () => fs.writeFileSync(copy, JSON.stringify({ creditKey: KEY_B }));
      const heldKey = () => (JSON.parse(fs.readFileSync(copy, 'utf8')) as { creditKey: string }).creditKey;
      const failReads = () =>
        h.setBeforeReadHook((p) => {
          if (p === copy) throw new Error('I/O error');
        });
      await launchWithKey(h, 7_000_000);
      holdB();
      const { notesStorage } = h.relaunch();
      failReads();
      const loaded = await notesStorage.NotesStorage.loadWalletState();
      assert.equal(loaded.creditKey, KEY_A);
      await notesStorage.NotesStorage.saveWalletState({ ...loaded, balanceMicros: 1 });
      assert.equal(heldKey(), KEY_B, 'a launch and a balance save leave it');

      h.setBeforeWriteHook((p) => {
        if (p.startsWith(copy)) throw new Error('disk full');
      });
      await notesStorage.savePersistedCreditKey(`pine_${'c'.repeat(64)}`);
      assert.equal(heldKey(), KEY_B, 'a failed copy of a new key leaves it');
      h.setBeforeWriteHook(null);

      // Readable again: B is kept for the listener before the copy is replaced.
      h.setBeforeReadHook(null);
      h.secureStore.set(SECURE_ITEM, KEY_A);
      assert.equal(await h.relaunch().notesStorage.loadPersistedCreditKey(), KEY_A);
      assert.equal(heldKey(), KEY_A);
      const kept = fs.readFileSync(path.join(h.docsDir, 'pine_notes_credit_key_conflict_v1.json'), 'utf8');
      assert.ok(kept.includes(KEY_B));
    }));

  it('a device backup keeps its recovery key while the saved one is unread, and is written again once found (last check: Carbon F2)', () =>
    withServer(async (h) => {
      const { next, store, unlock } = await launchLocked(h);
      const { writeCloudBackupSnapshot, readCloudBackupSnapshot } = h.loadModule('src/engine/storage/cloudBackup.ts') as {
        writeCloudBackupSnapshot: (params: Record<string, unknown>) => Promise<unknown>;
        readCloudBackupSnapshot: () => Promise<{ notesCreditKey?: string } | null>;
      };
      const on = { enabled: true, lastBackedUpAt: null };
      const settings = { cloudBackup: { settings: on, episodes: on, podcasts: on, playlists: on } };
      const backUp = async (notesCreditKey: string | null) => {
        await writeCloudBackupSnapshot({ deviceId: 'd', settings, podcasts: [], episodes: [], playlists: [], notesCreditKey });
        return (await readCloudBackupSnapshot())?.notesCreditKey;
      };
      assert.equal(await backUp(KEY_B), KEY_B);
      assert.equal(await backUp(null), KEY_B, 'unread: the last backup\'s key stays');
      unlock();
      assert.equal(await backUp(null), KEY_A, 'readable: the saved key');

      let backups = 0;
      const service = next.notesService as unknown as { registerNotesWalletBackupCallback: (cb: () => void) => void };
      service.registerNotesWalletBackupCallback(() => {
        backups += 1;
      });
      await store.getState().refreshWalletBalance();
      assert.deepEqual([store.getState().wallet.creditKey, backups], [KEY_A, 1]);
      await store.getState().disconnectCreditKey();
      assert.equal(await backUp(null), undefined, 'a removed key leaves the backup');
    }));

  it('a refresh that finds the key late also credits its paid top-up (last check: Carbon F3)', () =>
    withServer(async (h) => {
      const soon = Date.now() + 60_000;
      const { next, store, unlock } = await launchLocked(h, [
        { invoiceId: INVOICE, creditKey: KEY_A, expiresAtMs: soon, createdAt: Date.now() },
      ]);
      globalThis.fetch = paidServer(7_000_000);
      unlock();
      await store.getState().refreshWalletBalance();
      await flushAll();
      assert.deepEqual(await pendingIds(next), []);
      assert.equal(store.getState().topupsLogged, 1);
    }));

  it('Credits & Spending refreshes with no key loaded too (last check: Carbon F3)', () => {
    const screen = fs.readFileSync(path.join(process.cwd(), 'src/app/credits.tsx'), 'utf8');
    assert.equal(screen.match(/refreshWalletBalance\(\)/g)?.length, 2);
    assert.doesNotMatch(screen, /creditKey/);
  });

  it('a restore asks when the saved top-ups cannot be read (review round 1: Neon F1, Carbon F2)', () =>
    withServer(async (h) => {
      const store = await launchWithKey(h, 0);
      await store.getState().applyTopupResult({ creditKey: KEY_A, balanceMicros: 0 });
      globalThis.fetch = newKeyServer;
      await store.getState().refreshWalletBalance();
      const storage = h.notesStorage.NotesStorage as unknown as { loadPendingTopups: () => Promise<unknown[]> };
      const load = storage.loadPendingTopups;
      storage.loadPendingTopups = () => Promise.reject(new Error('disk busy'));
      const asked = await store.getState().restoreCreditKey(KEY_B, null).then(() => null, (err) => err);
      storage.loadPendingTopups = load;
      asksAbout(asked, {});
      assert.equal(asked.risk.pendingIds, null);
      assert.equal(store.getState().wallet.creditKey, KEY_A);
      await store.getState().restoreCreditKey(KEY_B, asked.risk);
      assert.equal(store.getState().wallet.creditKey, KEY_B);
    }));

  it('a failed startup drops no record, and the next one credits it (build 14: Carbon F1)', { timeout: 5_000 }, () =>
    withServer(async (h) => {
      const { next, store } = await relaunchBeforeStartup(h);
      globalThis.fetch = paidServer(7_000_000);
      const storage = next.notesStorage.NotesStorage as unknown as { loadWalletState: () => Promise<NotesWalletState> };
      const load = storage.loadWalletState;
      storage.loadWalletState = () => Promise.reject(new Error('disk busy'));
      assert.deepEqual(await store.getState().reconcilePendingTopups(), { settledCount: 0, processingIds: [] });
      assert.equal(store.getState().initialized, false);
      assert.deepEqual(await pendingIds(next), [INVOICE]);
      storage.loadWalletState = load;
      assert.equal((await store.getState().reconcilePendingTopups()).settledCount, 1);
    }));

  it('a restore asked for before startup read the key still asks first (build 14: Astra F1, Carbon F1)', () =>
    withServer(async (h) => {
      const { store } = await relaunchBeforeStartup(h);
      await assert.rejects(store.getState().restoreCreditKey(KEY_B, null), (err) => asksAbout(err, { balance: true }));
      assert.equal(store.getState().wallet.creditKey, KEY_A);
    }));

  it('a restore during a Lightning quote waits for the saved invoice, then asks first (build 14: Astra F1)', () =>
    withServer(async (h) => {
      const store = await launchWithKey(h, 0);
      const answer = gate();
      globalThis.fetch = (async (url: string) => {
        if (String(url).endsWith('/topup/invoice')) {
          await answer.opened;
          return json({ invoiceId: 'inv_quote_a', bolt11: 'lnbc1quote', amountSats: 5000, amountUsd: 5 });
        }
        if (String(url).endsWith('/wallet/balance')) return json({ balanceMicros: 0, pricing: DEFAULT_NOTES_PRICING });
        throw new TypeError('Network request failed');
      }) as unknown as typeof fetch;
      const quote = h.notesService.quoteLightningTopup(5, () => true);
      await flushAll();
      const restore = store.getState().restoreCreditKey(KEY_B, null);
      restore.catch(() => {});
      await flushAll();
      assert.equal(store.getState().wallet.creditKey, KEY_A, 'the key stays while the invoice is made');
      answer.open();
      assert.equal((await quote).payment?.creditKey, KEY_A);
      const asked = await restore.then(() => null, (err) => err);
      asksAbout(asked, { pendingIds: ['inv_quote_a'] });
      assert.equal(store.getState().wallet.creditKey, KEY_A);
      assert.deepEqual(await pendingIds(h), ['inv_quote_a']);
      await store.getState().restoreCreditKey(KEY_B, asked.risk);
      assert.equal(store.getState().wallet.creditKey, KEY_B, 'agreed to: the key changes');
    }));

  it('credits that land while a restore asks the server stop the switch (build 14: Astra F1)', () =>
    withServer(async (h) => {
      const store = await launchWithKey(h, 0);
      const answer = gate();
      globalThis.fetch = (async (url: string) => {
        if (!String(url).endsWith('/wallet/balance')) throw new TypeError('Network request failed');
        await answer.opened;
        return json({ balanceMicros: 0, pricing: DEFAULT_NOTES_PRICING });
      }) as unknown as typeof fetch;
      const restore = store.getState().restoreCreditKey(KEY_B, null);
      restore.catch(() => {});
      await flushAll();
      await store.getState().applyTopupResult({ creditKey: KEY_A, balanceMicros: 5_000_000 });
      answer.open();
      await assert.rejects(restore, (err) => asksAbout(err, { balance: true }));
      assert.equal(store.getState().wallet.creditKey, KEY_A);
    }));

  it('a quote no longer wanted asks for no invoice', () =>
    withServer(async (h) => {
      await launchWithKey(h, 0);
      assert.deepEqual(await h.notesService.quoteLightningTopup(5, () => false), { blocked: null, payment: null });
      assert.deepEqual(await pendingIds(h), []);
    }));

  for (const lightningFirst of [true, false]) {
    it(`overlapping settlements end on the server's balance, ${lightningFirst ? 'Lightning' : 'the store'} answering first (build 14: Astra F3)`, () =>
      withServer(async (h) => {
        const store = await launchWithPendingTopup(h);
        const poll = gate();
        const exchange = gate();
        let balanceReads = 0;
        // $3 held, $5 by Lightning counted first, then $10 from the store.
        globalThis.fetch = (async (url: string) => {
          if (String(url).includes('/topup/status/')) {
            await poll.opened;
            return json({ ...SETTLED, balanceMicros: 8_000_000, balanceUsd: 8 });
          }
          if (String(url).endsWith('/topup/iap')) {
            await exchange.opened;
            return json({ credited: true, balanceMicros: 18_000_000, balanceUsd: 18 });
          }
          if (String(url).endsWith('/wallet/balance')) {
            balanceReads += 1;
            return json({ balanceMicros: 18_000_000, balanceUsd: 18, pricing: DEFAULT_NOTES_PRICING });
          }
          throw new TypeError('Network request failed');
        }) as unknown as typeof fetch;
        const { appStoreCredits } = h.notesService;
        const tx = { transactionId: 'overlap-1', productId: 'com.spruceapp.player.credits.medium', jws: 'jws' };
        h.storeKitStub.unfinishedTransactions = async () => [tx];
        const replay = appStoreCredits.replay();
        const reconcile = store.getState().reconcilePendingTopups();
        await flushAll();
        const [first, second] = lightningFirst ? [poll, exchange] : [exchange, poll];
        first.open();
        await flushAll();
        h.storeKitStub.unfinishedTransactions = async () => [];
        second.open();
        await Promise.all([replay, reconcile]);
        await flushAll();
        assert.equal(store.getState().wallet.balanceMicros, 18_000_000);
        assert.equal(balanceReads, 1, 'one refresh, no polling');
        const loaded = await h.relaunch().notesStorage.NotesStorage.loadWalletState();
        assert.equal(loaded.balanceMicros, 18_000_000);
        assert.equal(store.getState().topupsLogged, 2, 'both payments reach the history (Astra F8)');
      }));
  }

  it('an old answer never lowers the balance while the refresh is offline (build 14: Astra F3)', () =>
    withServer(async (h) => {
      const store = await launchWithKey(h, 18_000_000);
      await store.getState().applyTopupResult({ creditKey: KEY_A, balanceMicros: 8_000_000, askedAtSeq: -1 });
      await flushAll();
      assert.deepEqual([store.getState().wallet.balanceMicros, store.getState().wallet.balanceUsd], [18_000_000, 18]);
    }));

  it('a reconcile names the invoices still being confirmed, also to a call that joins it (build 14: Astra F7)', () =>
    withServer(async (h) => {
      const store = await launchWithPendingTopup(h);
      const polls: string[] = [];
      globalThis.fetch = statusServer(() => 'Processing', polls);
      const found = await Promise.all([
        store.getState().reconcilePendingTopups(),
        store.getState().reconcilePendingTopups(),
      ]);
      const expected = { settledCount: 0, processingIds: [INVOICE] };
      assert.deepEqual(found, [expected, expected]);
      assert.equal(polls.length, 1);
    }));

  describe('the credits sheet recovers a saved invoice (build 14: Astra F4-F7)', () => {
    const saved = (invoiceId: string) => ({
      invoiceId,
      creditKey: KEY_A,
      expiresAtMs: Date.now() + 60_000,
      createdAt: Date.now(),
    });
    const sheet = (found: TopupReconcile, records = [saved('inv_saved')]) => {
      const s = {
        seq: 1,
        open: true,
        settled: 0,
        checked: gate(),
        loaded: gate(),
        recover: () =>
          recoverPendingTopup({
            reconcile: () => s.checked.opened.then(() => found),
            loadPending: () => s.loaded.opened.then(() => records),
            keyInUse: () => KEY_A,
            sheetOpen: () => s.open,
            quoteSeq: () => s.seq,
            onSettled: () => {
              s.settled += 1;
            },
          }),
      };
      return s;
    };
    const NOTHING: TopupReconcile = { settledCount: 0, processingIds: [] };

    it('F4: never over a quote asked for while the check or the read ran', async () => {
      for (const slow of ['checked', 'loaded'] as const) {
        const s = sheet(NOTHING);
        const recovering = s.recover();
        if (slow === 'loaded') s.checked.open();
        await flushAll();
        s.seq += 1;
        s.checked.open();
        s.loaded.open();
        assert.equal(await recovering, null, slow);
      }
    });

    it('F6: a settled invoice is reported, and another payable one still resumes', async () => {
      const s = sheet({ settledCount: 1, processingIds: [] }, [saved('inv_second')]);
      s.checked.open();
      s.loaded.open();
      const found = await s.recover();
      assert.equal(s.settled, 1);
      assert.deepEqual([found?.record.invoiceId, found?.status], ['inv_second', 'New']);
    });

    it('F7: a payment being confirmed resumes as Processing', async () => {
      const s = sheet({ settledCount: 0, processingIds: ['inv_saved'] });
      s.checked.open();
      s.loaded.open();
      assert.equal((await s.recover())?.status, 'Processing');
    });

    it('one being confirmed comes first, also past its expiry (review round 1: Neon F4, Carbon F5)', async () => {
      const paid = { ...saved('inv_paid'), expiresAtMs: Date.now() - 60_000 };
      const s = sheet({ settledCount: 0, processingIds: ['inv_paid'] }, [saved('inv_new'), paid]);
      s.checked.open();
      s.loaded.open();
      const found = await s.recover();
      assert.deepEqual([found?.record.invoiceId, found?.status], ['inv_paid', 'Processing']);

      const other = { ...paid, creditKey: KEY_B };
      const t = sheet({ settledCount: 0, processingIds: ['inv_paid'] }, [other]);
      t.checked.open();
      t.loaded.open();
      assert.equal(await t.recover(), null, 'never one of another key');
    });

    it('a sheet closed meanwhile shows and reports nothing', async () => {
      const s = sheet({ settledCount: 1, processingIds: [] });
      s.open = false;
      s.checked.open();
      s.loaded.open();
      assert.equal(await s.recover(), null);
      assert.equal(s.settled, 0);
    });

    it('F5: the amount controls take the invoice amount, a pack or a custom one', () => {
      assert.deepEqual(amountSelection(2, [2, 5, 10, 25]), { packUsd: 2, customText: '' });
      // Sats at a quote's rate come back as dollars with a tail (review round 1: GLM F1).
      assert.deepEqual(amountSelection(4.999999, [2, 5, 10, 25]), { packUsd: 5, customText: '' });
      assert.deepEqual(amountSelection(7.1300000001, [2, 5, 10, 25]), { packUsd: null, customText: '7.13' });
      const custom = amountSelection(15.5, [2, 5, 10, 25]);
      assert.equal(custom.packUsd, null);
      assert.deepEqual(parseCustomTopupUsd(custom.customText, { minUsd: 1, maxUsd: 100 }), {
        status: 'ok',
        amountUsd: 15.5,
      });
    });
  });

  for (const keyInUse of [true, false]) {
    const label = keyInUse ? 'with a key in use' : 'with no key in use';
    it(`a record that names no key goes once its expiry and the grace have passed, ${label} (round 4: Carbon F6)`, () =>
      withServer((h) =>
        withClock(async (clock) => {
          const store = await launchWithPendingTopup(h);
          if (!keyInUse) await store.getState().disconnectCreditKey();
          const LEGACY = 'inv_legacy_keyless';
          const [record] = await pendingRecords(h);
          await h.notesStorage.NotesStorage.upsertPendingTopup({ ...record, invoiceId: LEGACY, creditKey: undefined });
          clock.ms += 600_000 + PENDING_TOPUP_EXPIRY_GRACE_MS - 60_000;
          await store.getState().reconcilePendingTopups();
          assert.ok((await pendingIds(h)).includes(LEGACY), 'kept inside the grace');
          clock.ms += 120_000;
          await store.getState().reconcilePendingTopups();
          assert.ok(!(await pendingIds(h)).includes(LEGACY), 'never polled forever');
        })
      ));
  }
});

describe('1.0.2 review round 2: every copy of the recovery key stays whole', { timeout: 10_000 }, () => {
  const KEY_A = `pine_${'a'.repeat(64)}`;
  const KEY_B = `pine_${'b'.repeat(64)}`;
  const SECURE_ITEM = 'pine_notes_credit_key_v1';
  const KEY_FILE = 'pine_notes_credit_key_v1.json';
  const TEMP_FILE = `${KEY_FILE}.tmp`;
  const SYNCED_AT = 1_700_000_000_000;
  type Harness = ReturnType<typeof createNotesRuntimeHarness>;
  const walletOf = (creditKey: string | null, balanceMicros = 3_000_000): NotesWalletState => ({
    ...EMPTY_NOTES_WALLET,
    pricing: DEFAULT_NOTES_PRICING,
    creditKey,
    balanceMicros,
    balanceUsd: balanceMicros / 1_000_000,
    lastSyncedAt: creditKey ? SYNCED_AT : null,
  });
  const locked = async () => {
    throw new Error('Keychain locked');
  };
  /** SecureStore refuses everything until the returned function unlocks it. */
  const lockSecureStore = (h: Harness): (() => void) => {
    const { getItemAsync, setItemAsync, deleteItemAsync } = h.secureStoreApi;
    h.secureStoreApi.getItemAsync = locked;
    h.secureStoreApi.setItemAsync = locked;
    h.secureStoreApi.deleteItemAsync = locked;
    return () => Object.assign(h.secureStoreApi, { getItemAsync, setItemAsync, deleteItemAsync });
  };
  const fileIn = (h: Harness, name: string) => path.join(h.docsDir, name);
  /** The key a Documents file holds, or null when there is none. */
  const keyInFile = (h: Harness, name = KEY_FILE): string | null => {
    if (!fs.existsSync(fileIn(h, name))) return null;
    const raw = fs.readFileSync(fileIn(h, name), 'utf8');
    return raw ? ((JSON.parse(raw) as { creditKey?: string }).creditKey ?? null) : null;
  };
  const writeKeyFile = (h: Harness, key: string, name = KEY_FILE) =>
    fs.writeFileSync(fileIn(h, name), JSON.stringify({ creditKey: key }));
  const withHarness = async (run: (h: Harness) => Promise<void>): Promise<void> => {
    const h = createNotesRuntimeHarness();
    try {
      await run(h);
    } finally {
      h.cleanup();
    }
  };

  it('an install upgraded from 1.0.1 never removes or replaces its key while SecureStore is unreadable (Astra F1, Neon F1, Carbon F2, GLM F2, DeepSeek F4)', () =>
    withHarness(async (h) => {
      // 1.0.1 kept A in SecureStore and in Documents, and wrote no mark.
      h.secureStore.set(SECURE_ITEM, KEY_A);
      writeKeyFile(h, KEY_A);
      const next = h.relaunch();
      const unlock = lockSecureStore(h);
      assert.equal(await next.notesStorage.loadPersistedCreditKey(), KEY_A);
      await assert.rejects(next.notesStorage.NotesStorage.saveWalletState(walletOf(null), { clearKey: true }));
      await assert.rejects(next.notesStorage.savePersistedCreditKey(KEY_B));
      unlock();
      assert.equal(keyInFile(h), KEY_A);
      assert.equal(await next.notesStorage.loadPersistedCreditKey(), KEY_A);
    }));

  it("an upgraded install whose only trace is the key's cached balance still counts SecureStore as holding it", () =>
    withHarness(async (h) => {
      h.secureStore.set(SECURE_ITEM, KEY_A);
      await h.notesStorage.NotesStorage.loadStoredPreferences();
      // A 1.0.0 balance row: no walletTag field at all.
      h.writeKv(NOTES_WALLET_META_KEY, JSON.stringify({ balanceMicros: 3_000_000, balanceUsd: 3, lastSyncedAt: SYNCED_AT }));
      const next = h.relaunch();
      lockSecureStore(h);
      await assert.rejects(next.notesStorage.savePersistedCreditKey(KEY_B));
      assert.equal(keyInFile(h), null);
    }));

  it('a fresh install whose SecureStore never worked saves its first key in Documents, also after a keyless pricing save', () =>
    withHarness(async (h) => {
      lockSecureStore(h);
      await h.notesStorage.NotesStorage.saveWalletState({ ...walletOf(null), lastSyncedAt: SYNCED_AT });
      await h.notesStorage.NotesStorage.saveWalletState(walletOf(KEY_A));
      assert.equal(await h.relaunch().notesStorage.loadPersistedCreditKey(), KEY_A);
    }));

  it('a Documents copy whose replace failed keeps the old key, never the temp file\'s (Astra F2; round 3: Astra F2)', () =>
    withHarness(async (h) => {
      // SecureStore never works here: the Documents copy is the only one.
      lockSecureStore(h);
      await h.notesStorage.savePersistedCreditKey(KEY_A);
      // A native move that deletes its destination first, then fails.
      h.setBeforeMoveHook((_src, dest) => {
        if (fs.existsSync(dest)) fs.unlinkSync(dest);
        throw new Error('killed');
      });
      await assert.rejects(h.notesStorage.savePersistedCreditKey(KEY_B));
      h.setBeforeMoveHook(null);
      assert.equal(await h.relaunch().notesStorage.loadPersistedCreditKey(), KEY_A);
      assert.equal(keyInFile(h), KEY_A);
    }));

  it('removing the key also removes a temp copy an interrupted write left (Astra F14)', () =>
    withHarness(async (h) => {
      await h.notesStorage.NotesStorage.saveWalletState(walletOf(KEY_A));
      writeKeyFile(h, KEY_A, TEMP_FILE);
      await h.notesStorage.NotesStorage.saveWalletState(walletOf(null), { clearKey: true });
      assert.equal(fs.existsSync(fileIn(h, TEMP_FILE)), false);
      assert.equal(await h.relaunch().notesStorage.loadPersistedCreditKey(), null);
    }));

  it('a Documents copy that failed is written at the next wallet save (Astra F3)', () =>
    withHarness(async (h) => {
      h.setBeforeWriteHook((filePath) => {
        if (filePath.endsWith('.tmp')) throw new Error('disk full');
      });
      await h.notesStorage.NotesStorage.saveWalletState(walletOf(KEY_A));
      h.setBeforeWriteHook(null);
      assert.equal(keyInFile(h), null);
      await h.notesStorage.NotesStorage.saveWalletState(walletOf(KEY_A, 2_000_000));
      assert.equal(keyInFile(h), KEY_A);
    }));

  it('a launch that reads the key from SecureStore writes a missing or stale Documents copy again (Astra F3, Carbon F4)', () =>
    withHarness(async (h) => {
      await h.notesStorage.NotesStorage.saveWalletState(walletOf(KEY_A));
      fs.unlinkSync(fileIn(h, KEY_FILE));
      assert.equal(await h.relaunch().notesStorage.loadPersistedCreditKey(), KEY_A);
      assert.equal(keyInFile(h), KEY_A);
      writeKeyFile(h, KEY_B);
      assert.equal((await h.relaunch().notesStorage.NotesStorage.loadWalletState()).creditKey, KEY_A);
      assert.equal(keyInFile(h), KEY_A);
    }));

  it("a balance saved with no key in use is never the loaded key's (Carbon F4)", () =>
    withHarness(async (h) => {
      await h.notesStorage.NotesStorage.saveWalletState(walletOf(KEY_A));
      // A launch that could not read the key refreshed pricing with no key in use.
      await h.notesStorage.NotesStorage.saveWalletState({ ...walletOf(null, 0), lastSyncedAt: SYNCED_AT + 1 });
      const loaded = await h.relaunch().notesStorage.NotesStorage.loadWalletState();
      assert.deepEqual([loaded.creditKey, loaded.balanceMicros, loaded.lastSyncedAt], [KEY_A, 0, null]);
      assert.equal(keyReplacementRisk(loaded, false), 'unknown_balance');
      // A 1.0.0 row has no walletTag field: it is the key's.
      h.writeKv(NOTES_WALLET_META_KEY, JSON.stringify({ balanceMicros: 4_000_000, balanceUsd: 4, lastSyncedAt: SYNCED_AT }));
      const legacy = await h.relaunch().notesStorage.NotesStorage.loadWalletState();
      assert.deepEqual([legacy.balanceMicros, legacy.lastSyncedAt], [4_000_000, SYNCED_AT]);
    }));
});

describe("1.0.2 review round 3: the key's Documents copy moves the old one aside, never over it", { timeout: 20_000 }, () => {
  const KEY_A = `pine_${'a'.repeat(64)}`;
  const KEY_B = `pine_${'b'.repeat(64)}`;
  const KEY_Z = `pine_${'f'.repeat(64)}`;
  const KEY_FILE = 'pine_notes_credit_key_v1.json';
  const PREV_FILE = `${KEY_FILE}.prev`;
  const TEMP_FILE = `${KEY_FILE}.tmp`;
  const CONFLICT_FILE = 'pine_notes_credit_key_conflict_v1.json';
  const KEY_FILES = [KEY_FILE, PREV_FILE, TEMP_FILE];
  type Harness = ReturnType<typeof createNotesRuntimeHarness>;
  type FileOp = { kind: 'write' | 'move' | 'delete'; from: string; to?: string };
  const locked = async () => {
    throw new Error('Keychain locked');
  };
  /** SecureStore never works: the Documents copy is the only one. */
  const lockSecureStore = (h: Harness) =>
    Object.assign(h.secureStoreApi, { getItemAsync: locked, setItemAsync: locked, deleteItemAsync: locked });
  const fileIn = (h: Harness, name: string) => path.join(h.docsDir, name);
  const keyInFile = (h: Harness, name: string): string | null => {
    if (!fs.existsSync(fileIn(h, name))) return null;
    const raw = fs.readFileSync(fileIn(h, name), 'utf8');
    return raw ? ((JSON.parse(raw) as { creditKey?: string }).creditKey ?? null) : null;
  };
  const writeKeyFile = (h: Harness, name: string, key: string) =>
    fs.writeFileSync(fileIn(h, name), JSON.stringify({ creditKey: key }));
  const conflictKeys = (h: Harness): string[] =>
    fs.existsSync(fileIn(h, CONFLICT_FILE))
      ? (JSON.parse(fs.readFileSync(fileIn(h, CONFLICT_FILE), 'utf8')) as { creditKeys: string[] }).creditKeys
      : [];
  const withHarness = async (run: (h: Harness) => Promise<void>): Promise<void> => {
    const h = createNotesRuntimeHarness();
    try {
      await run(h);
    } finally {
      h.cleanup();
    }
  };
  /** Calls `onOp` before every write, move and delete of a key file, by name. */
  const watchFileOps = (h: Harness, onOp: (op: FileOp) => void) => {
    h.setBeforeWriteHook((p) => onOp({ kind: 'write', from: path.basename(p) }));
    h.setBeforeMoveHook((src, dest) => onOp({ kind: 'move', from: path.basename(src), to: path.basename(dest) }));
    h.setBeforeDeleteHook((p) => onOp({ kind: 'delete', from: path.basename(p) }));
  };
  const stopWatching = (h: Harness) => {
    h.setBeforeWriteHook(null);
    h.setBeforeMoveHook(null);
    h.setBeforeDeleteHook(null);
  };
  /** The key files as they are now, to put back as a kill left them. */
  const snapshotKeyFiles = (h: Harness): Map<string, string> =>
    new Map(KEY_FILES.filter((n) => fs.existsSync(fileIn(h, n))).map((n) => [n, fs.readFileSync(fileIn(h, n), 'utf8')]));
  const putBackKeyFiles = (h: Harness, files: Map<string, string>) => {
    for (const name of KEY_FILES) if (fs.existsSync(fileIn(h, name))) fs.unlinkSync(fileIn(h, name));
    for (const [name, text] of files) fs.writeFileSync(fileIn(h, name), text);
  };

  /** A Documents-only device with A saved, and optionally a stale `.prev` an earlier write left. */
  async function savedA(h: Harness, stalePrev: boolean) {
    lockSecureStore(h);
    await h.notesStorage.savePersistedCreditKey(KEY_A);
    if (stalePrev) writeKeyFile(h, PREV_FILE, KEY_Z);
  }

  /** The file steps a replace of A with B takes, and the one that puts B in place. */
  async function replaceSteps(stalePrev: boolean): Promise<{ ops: FileOp[]; inPlace: number }> {
    const ops: FileOp[] = [];
    await withHarness(async (h) => {
      await savedA(h, stalePrev);
      watchFileOps(h, (op) => ops.push(op));
      await h.notesStorage.savePersistedCreditKey(KEY_B);
    });
    const inPlace = ops.findIndex((op) => op.kind === 'move' && op.from === TEMP_FILE && op.to === KEY_FILE);
    assert.ok(inPlace > 0, JSON.stringify(ops));
    return { ops, inPlace };
  }

  for (const stalePrev of [false, true]) {
    const label = stalePrev ? ', with a stale .prev' : '';

    it(`a kill at any step of a replace reloads the last saved key, or the new one once in place${label} (Astra F2)`, async () => {
      const { ops, inPlace } = await replaceSteps(stalePrev);
      for (let killAt = 0; killAt <= ops.length; killAt += 1) {
        await withHarness(async (h) => {
          await savedA(h, stalePrev);
          let step = 0;
          let leftOnDisk: Map<string, string> | null = null;
          watchFileOps(h, () => {
            if (step++ !== killAt) return;
            leftOnDisk = snapshotKeyFiles(h);
            throw new Error('killed');
          });
          await h.notesStorage.savePersistedCreditKey(KEY_B).catch(() => {});
          stopWatching(h);
          // Killed: nothing after the step ran, no rollback either.
          if (leftOnDisk) putBackKeyFiles(h, leftOnDisk);
          const expected = killAt <= inPlace ? KEY_A : KEY_B;
          assert.equal(await h.relaunch().notesStorage.loadPersistedCreditKey(), expected, `killed before ${JSON.stringify(ops[killAt])}`);
        });
      }
    });

    it(`a replace that fails at any step never surfaces the new key${label} (Astra F2)`, async () => {
      const { ops } = await replaceSteps(stalePrev);
      for (let failAt = 0; failAt < ops.length; failAt += 1) {
        await withHarness(async (h) => {
          await savedA(h, stalePrev);
          let step = 0;
          watchFileOps(h, () => {
            if (step++ === failAt) throw new Error('disk error');
          });
          const saved = await h.notesStorage.savePersistedCreditKey(KEY_B).then(
            () => true,
            () => false
          );
          stopWatching(h);
          const at = JSON.stringify(ops[failAt]);
          assert.equal(await h.relaunch().notesStorage.loadPersistedCreditKey(), saved ? KEY_B : KEY_A, at);
          if (!saved) assert.ok(KEY_FILES.every((n) => keyInFile(h, n) !== KEY_B), `B left on disk after ${at}`);
        });
      }
    });
  }

  it('a refused replace puts back the only copy, also one left aside as .prev (Neon F2)', () =>
    withHarness(async (h) => {
      // SecureStore may hold a key and can't be read or emptied: a Documents-only save is refused.
      lockSecureStore(h);
      await h.notesStorage.NotesStorage.loadStoredPreferences();
      h.writeKv('pine_notes_secure_key_held_v1', '1');
      // A replace was cut off with the old copy moved aside.
      writeKeyFile(h, PREV_FILE, KEY_A);
      await assert.rejects(h.notesStorage.savePersistedCreditKey(KEY_B));
      assert.equal(await h.relaunch().notesStorage.loadPersistedCreditKey(), KEY_A);
      assert.ok(KEY_FILES.every((n) => keyInFile(h, n) !== KEY_B));
    }));

  it('removal leaves no key file: the copy, the one moved aside, and a temp file', () =>
    withHarness(async (h) => {
      await h.notesStorage.savePersistedCreditKey(KEY_A);
      writeKeyFile(h, PREV_FILE, KEY_Z);
      writeKeyFile(h, TEMP_FILE, KEY_B);
      await h.notesStorage.NotesStorage.saveWalletState({ ...EMPTY_NOTES_WALLET, pricing: DEFAULT_NOTES_PRICING }, { clearKey: true });
      assert.deepEqual(KEY_FILES.filter((n) => fs.existsSync(fileIn(h, n))), []);
      assert.equal(await h.relaunch().notesStorage.loadPersistedCreditKey(), null);
    }));

  it('a launch keeps a different Documents key in the conflict file before it writes SecureStore\'s key (Astra F1)', () =>
    withHarness(async (h) => {
      // 1.0.1 left A in SecureStore after a refused replacement, and B, funded, in Documents.
      h.secureStore.set('pine_notes_credit_key_v1', KEY_A);
      writeKeyFile(h, KEY_FILE, KEY_B);
      assert.equal(await h.relaunch().notesStorage.loadPersistedCreditKey(), KEY_A);
      assert.equal(keyInFile(h, KEY_FILE), KEY_A);
      assert.deepEqual(conflictKeys(h), [KEY_B]);
      // Later conflicts join it, newest first, three at most.
      const others = ['c', 'd', 'e'].map((c) => `pine_${c.repeat(64)}`);
      for (const key of others) {
        writeKeyFile(h, KEY_FILE, key);
        await h.relaunch().notesStorage.loadPersistedCreditKey();
      }
      assert.deepEqual(conflictKeys(h), [...others].reverse());
      // Never read as the key: with SecureStore unreadable, the Documents copy is.
      lockSecureStore(h);
      assert.equal(await h.relaunch().notesStorage.loadPersistedCreditKey(), KEY_A);
      fs.unlinkSync(fileIn(h, KEY_FILE));
      assert.equal(await h.relaunch().notesStorage.loadPersistedCreditKey(), null);
    }));

  it('a missing or unreadable Documents copy is written again with no conflict kept', () =>
    withHarness(async (h) => {
      h.secureStore.set('pine_notes_credit_key_v1', KEY_A);
      assert.equal(await h.relaunch().notesStorage.loadPersistedCreditKey(), KEY_A);
      fs.writeFileSync(fileIn(h, KEY_FILE), 'not a key');
      assert.equal(await h.relaunch().notesStorage.loadPersistedCreditKey(), KEY_A);
      assert.equal(keyInFile(h, KEY_FILE), KEY_A);
      assert.equal(fs.existsSync(fileIn(h, CONFLICT_FILE)), false);
    }));

  /** What Android's fallback move leaves when it is cut while copying: part of the new copy. */
  const PART_COPIES = ['', `{"creditKey":"${KEY_B.slice(0, 20)}`];

  it('a removal cut between its deletes never brings back the key a replace set aside (round 4: Neon F2)', async () => {
    const setUp = async (h: Harness) => {
      await h.notesStorage.savePersistedCreditKey(KEY_B);
      // A replace of A finished, but was cut before it deleted A, set aside.
      writeKeyFile(h, PREV_FILE, KEY_A);
    };
    const removeKey = (h: Harness) =>
      h.notesStorage.NotesStorage.saveWalletState({ ...EMPTY_NOTES_WALLET, pricing: DEFAULT_NOTES_PRICING }, { clearKey: true });
    for (let killAt = 0; killAt <= KEY_FILES.length; killAt += 1) {
      await withHarness(async (h) => {
        await setUp(h);
        let step = 0;
        let leftOnDisk: Map<string, string> | null = null;
        watchFileOps(h, (op) => {
          if (!KEY_FILES.includes(op.from) || step++ !== killAt) return;
          leftOnDisk = snapshotKeyFiles(h);
          throw new Error('killed');
        });
        await removeKey(h).catch(() => {});
        stopWatching(h);
        if (leftOnDisk) putBackKeyFiles(h, leftOnDisk);
        const loaded = await h.relaunch().notesStorage.loadPersistedCreditKey();
        assert.notEqual(loaded, KEY_A, `killed at delete ${killAt}`);
        if (!leftOnDisk) assert.equal(loaded, null);
      });
    }
  });

  for (const part of PART_COPIES) {
    const label = part ? 'a truncated' : 'an empty';
    /** A Documents-only device saved A, then a replace with B was cut while B was copied into place. */
    const cutWhileCopying = async (h: Harness) => {
      await savedA(h, false);
      let leftOnDisk: Map<string, string> | null = null;
      watchFileOps(h, (op) => {
        if (op.kind !== 'move' || op.from !== TEMP_FILE || op.to !== KEY_FILE) return;
        fs.writeFileSync(fileIn(h, KEY_FILE), part);
        leftOnDisk = snapshotKeyFiles(h);
        throw new Error('killed');
      });
      await h.notesStorage.savePersistedCreditKey(KEY_B).catch(() => {});
      stopWatching(h);
      assert.ok(leftOnDisk, 'cut while copying');
      putBackKeyFiles(h, leftOnDisk);
    };

    it(`${label} part copy left in place by a cut move is passed over for the key set aside (round 4: Neon F1, Carbon F2)`, () =>
      withHarness(async (h) => {
        await cutWhileCopying(h);
        assert.equal(await h.relaunch().notesStorage.loadPersistedCreditKey(), KEY_A);
        assert.equal(keyInFile(h, KEY_FILE), KEY_A, 'back in place');
      }));

    it(`a launch keeps the key set aside behind ${label} part copy in the conflict file (round 4: Neon F1, Carbon F2)`, () =>
      withHarness(async (h) => {
        const working = { ...h.secureStoreApi };
        await cutWhileCopying(h);
        // SecureStore works again, and holds another key.
        Object.assign(h.secureStoreApi, working);
        h.secureStore.set('pine_notes_credit_key_v1', KEY_Z);
        assert.equal(await h.relaunch().notesStorage.loadPersistedCreditKey(), KEY_Z);
        assert.equal(keyInFile(h, KEY_FILE), KEY_Z);
        assert.deepEqual(conflictKeys(h), [KEY_A]);
      }));
  }

  it('a failed write over a part copy keeps the key set aside, also when the part copy cannot be deleted (round 4: Neon F1, Carbon F2)', () =>
    withHarness(async (h) => {
      lockSecureStore(h);
      await h.notesStorage.NotesStorage.loadStoredPreferences();
      fs.writeFileSync(fileIn(h, KEY_FILE), PART_COPIES[1]);
      writeKeyFile(h, PREV_FILE, KEY_A);
      h.setBeforeDeleteHook((p) => {
        if (path.basename(p) === KEY_FILE) throw new Error('delete refused');
      });
      h.setBeforeWriteHook((p) => {
        if (path.basename(p) === TEMP_FILE) throw new Error('disk full');
      });
      await assert.rejects(h.notesStorage.savePersistedCreditKey(KEY_B));
      stopWatching(h);
      assert.equal(await h.relaunch().notesStorage.loadPersistedCreditKey(), KEY_A);
    }));

  it('a conflict file cut while copying keeps the keys set aside, and takes the new one (round 4: Neon F1)', () =>
    withHarness(async (h) => {
      fs.writeFileSync(fileIn(h, CONFLICT_FILE), '{"creditKeys":["pine_');
      fs.writeFileSync(fileIn(h, `${CONFLICT_FILE}.prev`), JSON.stringify({ creditKeys: [KEY_B] }));
      h.secureStore.set('pine_notes_credit_key_v1', KEY_A);
      writeKeyFile(h, KEY_FILE, KEY_Z);
      assert.equal(await h.relaunch().notesStorage.loadPersistedCreditKey(), KEY_A);
      assert.equal(keyInFile(h, KEY_FILE), KEY_A, 'repaired');
      assert.deepEqual(conflictKeys(h), [KEY_Z, KEY_B]);
    }));

  it('a refused replace whose new copy cannot be deleted leaves the old key in its place (round 4: Carbon F3)', () =>
    withHarness(async (h) => {
      await savedA(h, false);
      // Android's fallback move copies B into place, then cannot delete the temp file.
      h.setBeforeMoveHook((src, dest) => {
        if (path.basename(src) !== TEMP_FILE) return;
        fs.copyFileSync(src, dest);
        throw new Error('Failed to delete source after move');
      });
      // And the rollback cannot delete B either.
      h.setBeforeDeleteHook((p) => {
        if (path.basename(p) === KEY_FILE) throw new Error('delete refused');
      });
      await assert.rejects(h.notesStorage.savePersistedCreditKey(KEY_B));
      stopWatching(h);
      assert.equal(await h.relaunch().notesStorage.loadPersistedCreditKey(), KEY_A);
      assert.ok(KEY_FILES.every((n) => keyInFile(h, n) !== KEY_B), 'B left on disk');
    }));
});

describe('Caching fixes Round 1 — A1: download-time ad lookup hit & transient failure', () => {
  const autoPrefs = { ...DEFAULT_NOTES_PREFERENCES, autoCaptureListened: true, skipPrivateFeeds: false };
  const fundedWallet: NotesWalletState = {
    ...EMPTY_NOTES_WALLET,
    creditKey: SAMPLE_CREDIT_KEY,
    balanceMicros: 500_000,
    balanceUsd: 0.5,
  };

  type DownloadStore = {
    initializeNotes: () => Promise<void>;
    onEpisodeDownloaded: (
      input: Record<string, unknown>,
      options?: { skipAdLookup?: boolean }
    ) => Promise<{ audioHash?: string; adSegments: NoteAdSegment[]; queued: boolean }>;
    onEpisodeListened: (input: Record<string, unknown>) => Promise<EpisodeNote | null>;
    askForAdTimes: (input: Record<string, unknown>) => Promise<void>;
    pauseAdTimesPolling: () => void;
    pauseJobPolling: () => void;
  };

  function setupAutoDownloadStore(h: NotesRuntimeHarness): DownloadStore {
    const store = h.notesService.usePineNotesStore;
    store.setState({
      initialized: true,
      wallet: fundedWallet,
      preferences: autoPrefs,
    });
    return store.getState() as unknown as DownloadStore;
  }

  function sampleDownloadInput(suffix: string, overrides: Record<string, unknown> = {}) {
    return {
      episodeId: `ep-${suffix}`,
      podcastId: 'pod-1',
      podcastTitle: 'Daily Show',
      episodeTitle: `Episode ${suffix}`,
      feedUrl: 'https://feeds.example.com/daily.xml',
      episodeGuid: `guid-${suffix}`,
      mediaUrl: `https://cdn.example.com/daily-${suffix}.mp3`,
      durationSec: 1800,
      ...overrides,
    };
  }

  const isPaidNotesUrl = (u: string) => u.endsWith('/api/notes/lookup') || u.endsWith('/api/notes/queue');

  it('does not queue a paid Notes job when /ad-timestamps/lookup returns an ad-free final', async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      urls.push(url);
      if (url.endsWith('/ad-timestamps/lookup')) {
        return new Response(
          JSON.stringify({ hit: true, matchType: 'episodeKey', adSegments: [], possibleAdSegments: [], durationSec: 1800 }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected paid call: ${url}`);
    }) as typeof fetch;
    try {
      const store = setupAutoDownloadStore(h);
      const res = await store.onEpisodeDownloaded(sampleDownloadInput('adfree-1'));
      assert.equal(res.queued, false);
      assert.deepEqual(res.adSegments, []);
      assert.equal(urls.filter((u) => u.endsWith('/ad-timestamps/lookup')).length, 1);
      assert.equal(urls.some(isPaidNotesUrl), false);
    } finally {
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it('does not queue a paid Notes job on transient 429, 503, or network failure of download-time ad lookup', async () => {
    for (const mode of ['429', '503', 'network'] as const) {
      const h = createNotesRuntimeHarness();
      const origFetch = globalThis.fetch;
      const urls: string[] = [];
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        urls.push(url);
        if (url.endsWith('/ad-timestamps/lookup')) {
          if (mode === 'network') throw new Error('offline');
          return new Response(JSON.stringify({ error: mode === '429' ? 'RATE_LIMITED' : 'AD_JOBS_BUSY' }), {
            status: mode === '429' ? 429 : 503,
            headers: { 'content-type': 'application/json', 'retry-after': '30' },
          });
        }
        throw new Error(`Unexpected paid call on ${mode}: ${url}`);
      }) as typeof fetch;
      try {
        const store = setupAutoDownloadStore(h);
        const res = await store.onEpisodeDownloaded(sampleDownloadInput(`transient-${mode}`));
        assert.equal(res.queued, false, mode);
        assert.equal(urls.some(isPaidNotesUrl), false, mode);
      } finally {
        globalThis.fetch = origFetch;
        h.cleanup();
      }
    }
  });

  it('does not queue a paid Notes job when download-start ad ask failed transiently (429/503/network)', async () => {
    for (const mode of ['429', '503', 'network'] as const) {
      const h = createNotesRuntimeHarness();
      const origFetch = globalThis.fetch;
      const urls: string[] = [];
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        urls.push(url);
        if (url.endsWith('/ad-timestamps/request')) {
          if (mode === 'network') throw new Error('offline');
          return new Response(JSON.stringify({ error: mode === '429' ? 'RATE_LIMITED' : 'AD_JOBS_BUSY' }), {
            status: mode === '429' ? 429 : 503,
            headers: { 'content-type': 'application/json', 'retry-after': '30' },
          });
        }
        if (url.endsWith('/ad-timestamps/lookup')) {
          return new Response(JSON.stringify({ hit: false, adSegments: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error(`Unexpected paid call after ask ${mode}: ${url}`);
      }) as typeof fetch;
      const store = setupAutoDownloadStore(h);
      try {
        const ep = sampleDownloadInput(`ask-transient-${mode}`);
        await store.askForAdTimes({ ...ep, smartSkipMode: 'auto' });
        const res = await store.onEpisodeDownloaded(ep);
        assert.equal(res.queued, false, mode);
        assert.equal(urls.some(isPaidNotesUrl), false, mode);
      } finally {
        store.pauseAdTimesPolling();
        globalThis.fetch = origFetch;
        h.cleanup();
      }
    }
  });

  it('never starts a paid Notes job on download (clean miss, Smart Skip off, or private feed), while onEpisodeListened still auto-captures (ADR-056, amends ADR-012)', async () => {
    for (const scenario of ['clean_miss', 'smart_skip_off', 'private_feed'] as const) {
      const h = createNotesRuntimeHarness();
      const origFetch = globalThis.fetch;
      const urls: string[] = [];
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        urls.push(url);
        if (url.endsWith('/ad-timestamps/lookup')) {
          return new Response(JSON.stringify({ hit: false, adSegments: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.endsWith('/api/notes/lookup')) {
          return new Response(JSON.stringify({ status: 'miss' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.endsWith('/api/notes/queue')) {
          return new Response(JSON.stringify({ status: 'queued', jobId: `job-${scenario}` }), {
            status: 202,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }) as typeof fetch;
      const store = setupAutoDownloadStore(h);
      try {
        const ep =
          scenario === 'private_feed'
            ? sampleDownloadInput(scenario, { feedUrl: 'https://members.example.com/feed.xml?token=secret' })
            : sampleDownloadInput(scenario, { skipAdLookup: scenario === 'smart_skip_off' });
        const res = await store.onEpisodeDownloaded(ep);
        assert.equal(res.queued, false, `${scenario}: download must never start paid Notes`);
        assert.equal(urls.some(isPaidNotesUrl), false, `${scenario}: no /notes/lookup or /notes/queue on download`);
        if (scenario === 'clean_miss') {
          assert.equal(
            urls.filter((u) => u.endsWith('/ad-timestamps/lookup')).length,
            1,
            'free ad-timestamps lookup still runs on public Smart-Skip downloads'
          );
        } else {
          assert.equal(
            urls.filter((u) => u.endsWith('/ad-timestamps/lookup')).length,
            0,
            `${scenario}: no public ad-timestamps lookup when Smart Skip is off or feed is private`
          );
        }

        // Listening still triggers Automatic Notes capture via onEpisodeListened.
        const listened = await store.onEpisodeListened(ep);
        assert.equal(listened?.status, 'queued', `${scenario}: onEpisodeListened still auto-queues`);
        assert.equal(urls.some((u) => u.endsWith('/api/notes/queue')), true, `${scenario}: /queue runs on listen`);
      } finally {
        store.pauseJobPolling();
        globalThis.fetch = origFetch;
        h.cleanup();
      }
    }
  });
});

describe('Caching fixes Round 1 — A2: captureEpisodeNow dedupe, failed auto-skip, and retry tap guard', () => {
  const autoPrefs = { ...DEFAULT_NOTES_PREFERENCES, autoCaptureListened: true, skipPrivateFeeds: false };
  const fundedWallet: NotesWalletState = {
    ...EMPTY_NOTES_WALLET,
    creditKey: SAMPLE_CREDIT_KEY,
    balanceMicros: 500_000,
    balanceUsd: 0.5,
  };

  it('shouldAutoQueueEpisodeForNotes skips failed notes for automatic capture', () => {
    const decision = shouldAutoQueueEpisodeForNotes({
      wallet: fundedWallet,
      preferences: autoPrefs,
      feedUrl: 'https://feeds.example.com/daily.xml',
      mediaUrl: 'https://cdn.example.com/ep1.mp3',
      existingNoteStatus: 'failed',
    });
    assert.deepEqual(decision, { action: 'skip', reason: 'previous_failure' });

    const pendingDecision = shouldAutoQueueEpisodeForNotes({
      wallet: fundedWallet,
      preferences: autoPrefs,
      feedUrl: 'https://feeds.example.com/daily.xml',
      mediaUrl: 'https://cdn.example.com/ep1.mp3',
      existingNoteStatus: 'pending_backfill',
    });
    assert.equal(pendingDecision.action, 'queue_now');
  });

  it('captureEpisodeNow deduplicates concurrent calls for the same episode key and allows a later retry after failure', async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    let lookupCalls = 0;
    let queueCalls = 0;
    let releaseLookup: (() => void) | null = null;
    let failNext = false;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/notes/lookup')) {
        lookupCalls += 1;
        if (failNext) {
          return new Response(JSON.stringify({ error: 'SERVER_ERROR' }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          });
        }
        await new Promise<void>((resolve) => {
          releaseLookup = resolve;
        });
        return new Response(JSON.stringify({ status: 'miss' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/notes/queue')) {
        queueCalls += 1;
        return new Response(JSON.stringify({ status: 'queued', jobId: `job-${queueCalls}` }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const store = h.notesService.usePineNotesStore;
    store.setState({ initialized: true, wallet: fundedWallet, preferences: autoPrefs });
    const api = store.getState() as unknown as {
      captureEpisodeNow: (input: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<EpisodeNote>;
      pauseJobPolling: () => void;
    };
    const ep = {
      episodeId: 'ep-dedupe-1',
      podcastId: 'pod-1',
      podcastTitle: 'Daily Show',
      episodeTitle: 'Dedupe Ep',
      feedUrl: 'https://feeds.example.com/daily.xml',
      episodeGuid: 'guid-dedupe-1',
      mediaUrl: 'https://cdn.example.com/dedupe-1.mp3',
      durationSec: 1800,
    };

    try {
      const p1 = api.captureEpisodeNow(ep);
      const p2 = api.captureEpisodeNow(ep);
      // Wait for lookup to start
      for (let i = 0; i < 50 && !releaseLookup; i += 1) {
        await new Promise((r) => setImmediate(r));
      }
      assert.equal(lookupCalls, 1, 'second concurrent capture joins the first');
      releaseLookup!();
      const [n1, n2] = await Promise.all([p1, p2]);
      assert.equal(lookupCalls, 1);
      assert.equal(queueCalls, 1);
      assert.equal(n1.jobId, 'job-1');
      assert.equal(n2.jobId, 'job-1');

      // Different episode key fails cleanly and releases its in-flight slot so a later retry runs.
      const epFail = { ...ep, episodeId: 'ep-dedupe-2', episodeGuid: 'guid-dedupe-2', mediaUrl: 'https://cdn.example.com/dedupe-2.mp3' };
      failNext = true;
      await assert.rejects(() => api.captureEpisodeNow(epFail));
      failNext = false;
      releaseLookup = null;
      const retryPromise = api.captureEpisodeNow(epFail);
      for (let i = 0; i < 50 && !releaseLookup; i += 1) {
        await new Promise((r) => setImmediate(r));
      }
      releaseLookup!();
      const retried = await retryPromise;
      assert.equal(retried.status, 'queued');
      assert.equal(queueCalls, 2);
    } finally {
      api.pauseJobPolling();
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it('skips failed notes on automatic onEpisodeListened/onEpisodeDownloaded while manual retryNote still runs', async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    let paidCalls = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/ad-timestamps/lookup')) {
        return new Response(JSON.stringify({ hit: false, adSegments: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/notes/lookup')) {
        paidCalls += 1;
        return new Response(JSON.stringify({ status: 'miss' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/notes/queue')) {
        paidCalls += 1;
        return new Response(JSON.stringify({ status: 'queued', jobId: 'job-manual-retry' }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const failedNote = makeSampleNote({ status: 'failed', errorMessage: 'Audio too long.' });
    const store = h.notesService.usePineNotesStore;
    store.setState({
      initialized: true,
      wallet: fundedWallet,
      preferences: autoPrefs,
      notes: [failedNote],
      notesByKey: { [failedNote.episodeKey]: failedNote },
    });
    const api = store.getState() as unknown as {
      onEpisodeListened: (input: Record<string, unknown>) => Promise<EpisodeNote | null>;
      onEpisodeDownloaded: (input: Record<string, unknown>) => Promise<{ queued: boolean }>;
      retryNote: (episodeKey: string) => Promise<EpisodeNote>;
      pauseJobPolling: () => void;
    };
    const ep = {
      episodeId: failedNote.episodeId,
      podcastId: failedNote.podcastId,
      podcastTitle: failedNote.podcastTitle,
      episodeTitle: failedNote.episodeTitle,
      feedUrl: failedNote.feedUrl,
      episodeGuid: failedNote.episodeGuid,
      mediaUrl: failedNote.mediaUrl,
      durationSec: failedNote.durationSec,
    };

    try {
      const listened = await api.onEpisodeListened(ep);
      assert.equal(listened?.status, 'failed');
      const downloaded = await api.onEpisodeDownloaded(ep);
      assert.equal(downloaded.queued, false);
      assert.equal(paidCalls, 0, 'automatic triggers must not re-queue a failed note');

      const retried = await api.retryNote(failedNote.episodeKey);
      assert.equal(retried.status, 'queued');
      assert.equal(retried.jobId, 'job-manual-retry');
      assert.equal(paidCalls, 2, 'manual Retry still runs /lookup + /queue');
    } finally {
      api.pauseJobPolling();
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it('useNoteActions.retryFailedNote guards against overlapping retry taps per episodeKey', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../../src/components/notes/useNoteActions.ts'),
      'utf8'
    );
    assert.ok(src.includes('retryingKeysRef'), 'tracks in-flight retries in a ref Set');
    assert.ok(src.includes('if (retryingKeysRef.current.has(note.episodeKey)) return;'));
    assert.ok(src.includes('retryingKeysRef.current.add(note.episodeKey);'));
    assert.ok(src.includes('retryingKeysRef.current.delete(note.episodeKey);'));
  });
});

describe('Caching fixes Round 1 — A4: Notes AI search 0-ready-notes guard', () => {
  it('skips /search-expand and /search-rerank when there are 0 ready notes', async () => {
    let calls = 0;
    const mockFetch: NotesFetchLike = async () => {
      calls += 1;
      throw new Error('should not be called with 0 ready notes');
    };
    const emptyRes = await searchNotesHybridPure({
      notes: [],
      query: 'cutting knives',
      nowMs: FIXED_NOW_MS,
      useAi: true,
      creditKey: SAMPLE_CREDIT_KEY,
      hasCredits: true,
      fetchImpl: mockFetch,
    });
    assert.equal(emptyRes.mode, 'local');
    assert.equal(calls, 0);

    const nonReadyRes = await searchNotesHybridPure({
      notes: [makeSampleNote({ status: 'queued' }), makeSampleNote({ status: 'failed' })],
      query: 'cutting knives',
      nowMs: FIXED_NOW_MS,
      useAi: true,
      creditKey: SAMPLE_CREDIT_KEY,
      hasCredits: true,
      fetchImpl: mockFetch,
    });
    assert.equal(nonReadyRes.mode, 'local');
    assert.equal(calls, 0);
  });
});

describe('Caching fixes Round 1 — Carbon Batch 1 review fixes (A2)', () => {
  const autoPrefs = { ...DEFAULT_NOTES_PREFERENCES, autoCaptureListened: true, skipPrivateFeeds: false };
  const fundedWallet: NotesWalletState = {
    ...EMPTY_NOTES_WALLET,
    creditKey: SAMPLE_CREDIT_KEY,
    balanceMicros: 500_000,
    balanceUsd: 0.5,
  };

  it('A2 Carbon F1: manual capture joining an in-flight auto capture upgrades it so toggling autoCapture off never aborts it and 402 still saves pending_backfill', async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    let releaseLookup: (() => void) | null = null;
    let mode: 'queue' | '402' = 'queue';
    let queueCalls = 0;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/notes/lookup')) {
        await new Promise<void>((resolve) => {
          releaseLookup = resolve;
        });
        if (mode === '402') {
          return new Response(
            JSON.stringify({ error: 'INSUFFICIENT_CREDITS', balanceMicros: 0 }),
            { status: 402, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ status: 'miss' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/notes/queue')) {
        queueCalls += 1;
        return new Response(JSON.stringify({ status: 'queued', jobId: 'job-manual-join' }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const store = h.notesService.usePineNotesStore;
    store.setState({ initialized: true, wallet: fundedWallet, preferences: autoPrefs });
    const api = store.getState() as unknown as {
      captureEpisodeNow: (input: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<EpisodeNote>;
      pauseJobPolling: () => void;
    };
    const ep1 = {
      episodeId: 'ep-join-1',
      podcastId: 'pod-1',
      podcastTitle: 'Show',
      episodeTitle: 'Join 1',
      feedUrl: 'https://feeds.example.com/join.xml',
      episodeGuid: 'guid-join-1',
      mediaUrl: 'https://cdn.example.com/join-1.mp3',
      durationSec: 1800,
    };

    try {
      // Scenario 1: Auto capture starts, manual capture joins, then autoCaptureListened is toggled off -> still queues!
      const autoP = api.captureEpisodeNow(ep1, { isAutoCapture: true });
      const manualP = api.captureEpisodeNow(ep1);
      for (let i = 0; i < 50 && !releaseLookup; i += 1) await new Promise((r) => setImmediate(r));
      store.setState({ preferences: { ...autoPrefs, autoCaptureListened: false } });
      releaseLookup!();
      const [r1, r2] = await Promise.all([autoP, manualP]);
      assert.equal(queueCalls, 1);
      assert.equal(r1.status, 'queued');
      assert.equal(r2.status, 'queued');

      // Scenario 2: Auto capture starts, manual capture joins, server returns 402 -> pending_backfill stub IS saved!
      const ep2 = { ...ep1, episodeId: 'ep-join-2', episodeGuid: 'guid-join-2', mediaUrl: 'https://cdn.example.com/join-2.mp3' };
      const ep2Key = computeEpisodeKey({ feedUrl: ep2.feedUrl, guid: ep2.episodeGuid });
      store.setState({ preferences: autoPrefs, wallet: fundedWallet });
      mode = '402';
      releaseLookup = null;
      const auto402 = api.captureEpisodeNow(ep2, { isAutoCapture: true });
      const manual402 = api.captureEpisodeNow(ep2);
      for (let i = 0; i < 50 && !releaseLookup; i += 1) await new Promise((r) => setImmediate(r));
      releaseLookup!();
      await assert.rejects(() => auto402);
      await assert.rejects(() => manual402);
      const saved = (store.getState() as unknown as { notesByKey: Record<string, EpisodeNote> }).notesByKey[ep2Key];
      assert.equal(saved?.status, 'pending_backfill', 'manual caller joining auto capture still gets pending_backfill on 402');
    } finally {
      api.pauseJobPolling();
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it('A1 listen-only rule (ADR-056): offline listen stores nothing and never captures in background; later online listen captures once', async () => {
    // Pure helper checks: transient error classification.
    assert.equal(isTransientAutoCaptureError(new NotesApiError('NETWORK', 'offline')), true);
    assert.equal(isTransientAutoCaptureError(new NotesApiError('RATE_LIMITED', '429', { statusCode: 429 })), true);
    assert.equal(isTransientAutoCaptureError(new NotesApiError('SERVER_ERROR', '500', { statusCode: 500 })), true);
    assert.equal(isTransientAutoCaptureError(new NotesApiError('SERVER_ERROR', '503', { statusCode: 503 })), true);
    assert.equal(isTransientAutoCaptureError(new NotesApiError('SERVER_ERROR', '504', { statusCode: 504 })), true);
    assert.equal(isTransientAutoCaptureError(new NotesApiError('SERVER_ERROR', '408', { statusCode: 408 })), true);
    assert.equal(isTransientAutoCaptureError(new NotesApiError('INVALID_INPUT', '400', { statusCode: 400 })), false);
    assert.equal(isTransientAutoCaptureError(new NotesApiError('NOT_CONFIGURED', '503', { statusCode: 503 })), false);
    assert.equal(isTransientAutoCaptureError(new NotesApiError('SERVER_ERROR', '422', { statusCode: 422 })), false);

    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    let lookupCalls = 0;
    let queueCalls = 0;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/notes/lookup')) {
        lookupCalls += 1;
        return new Response(JSON.stringify({ status: 'miss' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/notes/queue')) {
        queueCalls += 1;
        return new Response(JSON.stringify({ status: 'queued', jobId: `job-online-${queueCalls}` }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/notes/wallet/balance') || url.endsWith('/api/notes/health')) {
        return new Response(JSON.stringify({ balanceMicros: 500_000, balanceUsd: 0.5, ready: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const pod = {
      id: 'pod-plane',
      title: 'Plane Show',
      feedUrl: 'https://feeds.example.com/plane.xml',
      isImportedMedia: false,
      settings: {},
    };
    const epRecord = {
      id: 'ep-plane-1',
      podcastId: pod.id,
      title: 'Offline Flight Ep',
      guid: 'guid-plane-1',
      mediaUrl: 'https://cdn.example.com/plane-1.mp3',
      durationMs: 1800_000,
      downloadStatus: 'downloaded',
      isArchived: false,
    };
    const captureInput = {
      episodeId: epRecord.id,
      podcastId: pod.id,
      podcastTitle: pod.title,
      episodeTitle: epRecord.title,
      feedUrl: pod.feedUrl,
      episodeGuid: epRecord.guid,
      mediaUrl: epRecord.mediaUrl,
      durationSec: 1800,
      listenedAt: FIXED_NOW_MS,
    };
    const epKey = computeEpisodeKey({ feedUrl: pod.feedUrl, guid: epRecord.guid });

    try {
      h.pineStoreState.podcasts = [pod];
      h.pineStoreState.episodes = [epRecord];
      h.pineStoreState.networkBlockKind = 'offline';
      await h.notesStorage.NotesStorage.saveWalletState(fundedWallet);
      await h.notesStorage.NotesStorage.savePreferences(autoPrefs);
      const store = h.notesService.usePineNotesStore;
      await store.getState().initializeNotes();

      const api = store.getState() as unknown as {
        onEpisodeListened: (input: Record<string, unknown>) => Promise<EpisodeNote | null>;
        pollPendingJobs: (opts?: Record<string, unknown>) => Promise<{ completed: number; failed: number }>;
        pauseJobPolling: () => void;
      };

      // 1. Listen while offline: captures nothing, makes 0 network calls, stores nothing (no failed note, no deferral).
      const offlineRes = await api.onEpisodeListened(captureInput);
      assert.equal(offlineRes, null, 'offline auto capture stores nothing');
      assert.equal(lookupCalls, 0, 'offline listen sends no lookup');
      assert.equal(queueCalls, 0, 'offline listen sends no queue');
      assert.equal(store.getState().notesByKey[epKey], undefined, 'no failed note stored in memory');
      assert.equal(await h.notesStorage.NotesStorage.getNoteById(epKey), null, 'no failed note persisted to SQLite');
      assert.equal(h.readKv('pine_notes_deferred_auto_v1'), null, 'no persistent deferred-capture record stored');

      // 2. Coming back online (network recovery / pending job poll) NEVER captures in the background!
      h.pineStoreState.networkBlockKind = 'none';
      h.pineStoreState.emitChange?.({ networkBlockKind: 'offline' });
      await api.pollPendingJobs();
      await new Promise((r) => setImmediate(r));
      assert.equal(lookupCalls, 0, 'reconnecting alone never captures in the background');
      assert.equal(queueCalls, 0, 'reconnecting alone never queues in the background');
      assert.equal(store.getState().notesByKey[epKey], undefined);

      // 3. Later online listen of the same episode captures ONCE; replaying again skips cleanly.
      const onlineRes = await api.onEpisodeListened(captureInput);
      assert.equal(onlineRes?.status, 'queued', 'later online listen captures the episode');
      assert.equal(store.getState().notesByKey[epKey]?.status, 'queued');
      assert.equal(lookupCalls, 1);
      assert.equal(queueCalls, 1);

      const secondOnlineRes = await api.onEpisodeListened(captureInput);
      assert.equal(secondOnlineRes?.status, 'queued');
      assert.equal(lookupCalls, 1, 'second online listen does not re-lookup');
      assert.equal(queueCalls, 1, 'second online listen does not re-queue');

      // 4. Transient pre-queue 503/500/429 errors during online automatic capture also store nothing.
      const origNow = Date.now;
      let fakeNow = FIXED_NOW_MS;
      Date.now = () => fakeNow;
      try {
        for (const status of [503, 500, 429]) {
          fakeNow += 60_000;
          const prevFetch = globalThis.fetch;
          globalThis.fetch = (async () =>
            new Response(JSON.stringify({ error: 'TRANSIENT' }), {
              status,
              headers: { 'content-type': 'application/json' },
            })) as typeof fetch;
          try {
            const transientEp = {
              ...captureInput,
              episodeId: `ep-transient-${status}`,
              episodeGuid: `guid-transient-${status}`,
              mediaUrl: `https://cdn.example.com/transient-${status}.mp3`,
            };
            const transientKey = computeEpisodeKey({ feedUrl: pod.feedUrl, guid: transientEp.episodeGuid });
            const res = await api.onEpisodeListened(transientEp);
            assert.equal(res, null, `HTTP ${status} pre-queue must not persist a failed note`);
            assert.equal(store.getState().notesByKey[transientKey], undefined, `HTTP ${status} leaves no failed note`);
          } finally {
            globalThis.fetch = prevFetch;
          }
        }
      } finally {
        Date.now = origNow;
      }
    } finally {
      (h.notesService.usePineNotesStore.getState() as unknown as { pauseJobPolling?: () => void }).pauseJobPolling?.();
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it('A2 Astra F1: manual capture for a different subscription or wallet never joins/upgrades an in-flight auto capture and serializes separately', async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    let releasePublicLookup: (() => void) | null = null;
    const queuedBodies: Record<string, unknown>[] = [];
    const lookupKeys: string[] = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith('/api/notes/lookup')) {
        lookupKeys.push(String(body.episodeKey ?? ''));
        if (lookupKeys.length === 1) {
          await new Promise<void>((resolve) => {
            releasePublicLookup = resolve;
          });
        }
        return new Response(JSON.stringify({ status: 'miss' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/notes/queue')) {
        queuedBodies.push(body);
        return new Response(JSON.stringify({ status: 'queued', jobId: `job-${queuedBodies.length}` }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const store = h.notesService.usePineNotesStore;
    store.setState({ initialized: true, wallet: fundedWallet, preferences: autoPrefs });
    const api = store.getState() as unknown as {
      captureEpisodeNow: (input: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<EpisodeNote>;
      pauseJobPolling: () => void;
    };

    const publicEp = {
      episodeId: 'ep-f1-pub',
      podcastId: 'pod-pub',
      podcastTitle: 'Show',
      episodeTitle: 'Episode 1',
      feedUrl: 'https://feeds.example.com/feed',
      episodeGuid: 'shared-guid-f1',
      mediaUrl: 'https://cdn.example.com/public-preview.mp3',
      durationSec: 1800,
    };
    const memberEp = {
      episodeId: 'ep-f1-mem',
      podcastId: 'pod-mem',
      podcastTitle: 'Show (Members)',
      episodeTitle: 'Episode 1',
      feedUrl: 'https://feeds.example.com/feed?token=member',
      episodeGuid: 'shared-guid-f1',
      mediaUrl: 'https://cdn.example.com/member-full.mp3',
      durationSec: 3600,
    };

    try {
      // 1. Public automatic capture starts lookup.
      const autoPublicP = api.captureEpisodeNow(publicEp, { isAutoCapture: true });
      for (let i = 0; i < 50 && !releasePublicLookup; i += 1) await new Promise((r) => setImmediate(r));
      assert.ok(releasePublicLookup, 'public lookup started');

      // 2. Listener turns off Automatic Notes and manually requests the subscriber edition (same local episodeKey).
      store.setState({ preferences: { ...autoPrefs, autoCaptureListened: false } });
      const manualMemberP = api.captureEpisodeNow(memberEp);

      // 3. Release public lookup: autoPublicP MUST abort without queueing public audio!
      releasePublicLookup!();
      const [, memRes] = await Promise.all([autoPublicP, manualMemberP]);

      assert.equal(queuedBodies.length, 1, 'only the subscriber edition should be queued');
      assert.equal(
        queuedBodies[0].mediaUrl,
        memberEp.mediaUrl,
        'manual subscriber capture must queue member audio, never public preview audio'
      );
      assert.ok(queuedBodies[0].sourceHash, 'queued under private v2 sourceHash identity');
      assert.equal(queuedBodies[0].feedUrl, undefined, 'private feed URL must never be sent');
      assert.equal(memRes.status, 'queued');
      assert.equal(memRes.isPrivateFeed, true);
    } finally {
      api.pauseJobPolling();
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it('A2 Astra F1: wallet switch and blocked callers never join or upgrade an in-flight capture', async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    const keyA = SAMPLE_CREDIT_KEY;
    const keyB = `pine_${'f'.repeat(64)}`;
    let releaseFirstLookup: (() => void) | null = null;
    const queuedAuthKeys: string[] = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      if (url.endsWith('/api/notes/wallet/balance') || url.endsWith('/api/notes/wallet')) {
        return new Response(JSON.stringify({ balanceMicros: 500_000, balanceUsd: 0.5 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/notes/archive/list')) {
        return new Response(JSON.stringify({ items: [], totalBytes: 0, estimatedMonthlyMicros: 0 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/notes/lookup')) {
        if (!releaseFirstLookup) {
          await new Promise<void>((resolve) => {
            releaseFirstLookup = resolve;
          });
        }
        return new Response(JSON.stringify({ status: 'miss' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/notes/queue')) {
        queuedAuthKeys.push(auth);
        return new Response(JSON.stringify({ status: 'queued', jobId: `job-wallet-${queuedAuthKeys.length}` }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const store = h.notesService.usePineNotesStore;
    store.setState({
      initialized: true,
      wallet: { ...fundedWallet, creditKey: keyA },
      preferences: { ...autoPrefs, skipPrivateFeeds: true },
    });
    const api = store.getState() as unknown as {
      captureEpisodeNow: (input: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<EpisodeNote>;
      restoreCreditKey: (k: string) => Promise<NotesWalletState>;
      pauseJobPolling: () => void;
    };
    const ep = {
      episodeId: 'ep-wallet-f1',
      podcastId: 'pod-w',
      podcastTitle: 'Show',
      episodeTitle: 'Wallet Switch Ep',
      feedUrl: 'https://feeds.example.com/wallet-f1.xml',
      episodeGuid: 'guid-wallet-f1',
      mediaUrl: 'https://cdn.example.com/wallet-f1.mp3',
      durationSec: 1800,
    };

    try {
      // Start auto capture under wallet A.
      const autoA = api.captureEpisodeNow(ep, { isAutoCapture: true });
      for (let i = 0; i < 50 && !releaseFirstLookup; i += 1) await new Promise((r) => setImmediate(r));
      assert.ok(releaseFirstLookup);

      // A blocked private-feed caller on the same local key must fail immediately without upgrading autoA!
      await assert.rejects(
        () => api.captureEpisodeNow({ ...ep, feedUrl: `${ep.feedUrl}?token=priv` }),
        (err: unknown) =>
          typeof err === 'object' && err !== null && (err as { code?: string }).code === 'INVALID_INPUT'
      );

      // Switch to wallet B and manually request capture on the same episode.
      await api.restoreCreditKey(keyB);
      const manualB = api.captureEpisodeNow(ep);

      // Release wallet A's lookup: autoA sees walletEpoch changed and aborts WITHOUT billing wallet A!
      releaseFirstLookup!();
      const [, resB] = await Promise.all([autoA, manualB]);
      assert.equal(resB.status, 'queued');
      assert.deepEqual(
        queuedAuthKeys,
        [`Bearer ${keyB}`],
        'only wallet B is billed; wallet A auto capture aborts cleanly without joining'
      );
    } finally {
      if (releaseFirstLookup) (releaseFirstLookup as () => void)();
      api.pauseJobPolling();
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });
});

describe('Caching fixes Round 2 — Astra F1, F4, F5, F6, F11', () => {
  const autoPrefs = { ...DEFAULT_NOTES_PREFERENCES, autoCaptureListened: true, skipPrivateFeeds: false };
  const fundedWallet: NotesWalletState = {
    ...EMPTY_NOTES_WALLET,
    creditKey: SAMPLE_CREDIT_KEY,
    balanceMicros: 500_000,
    balanceUsd: 0.5,
  };

  it('Astra F1: lost automatic /queue response pins sentNote so rotated private audio probes original key first (ADR-034)', async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    const origDateNow = Date.now;
    let fakeNow = 1_750_000_000_000;
    Date.now = () => fakeNow;
    const lookupKeys: string[] = [];
    const queuedBodies: Record<string, unknown>[] = [];
    let phase: 'lose_queue' | 'recover' = 'lose_queue';

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith('/api/notes/lookup')) {
        lookupKeys.push(String(body.episodeKey ?? ''));
        if (phase === 'lose_queue') {
          return new Response(JSON.stringify({ status: 'miss' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        // Server still holds the job started by the lost `/queue` response under the original key!
        return new Response(JSON.stringify({ status: 'processing', jobId: 'job-original-lost-res' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/notes/queue')) {
        queuedBodies.push(body);
        throw new TypeError('Network request failed');
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const store = h.notesService.usePineNotesStore;
    store.setState({ initialized: true, wallet: fundedWallet, preferences: autoPrefs });
    const api = store.getState() as unknown as {
      onEpisodeListened: (input: Record<string, unknown>) => Promise<EpisodeNote | null>;
      pauseJobPolling: () => void;
    };

    const feedUrl = 'https://members.example.com/feed.xml?token=priv1';
    const ep1 = {
      episodeId: 'ep-r2-f1',
      podcastId: 'pod-priv',
      podcastTitle: 'Members Show',
      episodeTitle: 'Secret Ep',
      feedUrl,
      episodeGuid: 'guid-r2-f1',
      mediaUrl: 'https://cdn.example.com/sig-path-1/ep.mp3',
      durationSec: 1800,
    };
    const localKey = computeEpisodeKey({ feedUrl, guid: ep1.episodeGuid });

    try {
      // 1. Automatic capture dispatches `/queue` under sig-path-1 and loses the response (NETWORK).
      await api.onEpisodeListened(ep1);
      assert.equal(queuedBodies.length, 1);
      const pinned = store.getState().notesByKey[localKey];
      assert.ok(pinned, 'uncertain /queue failure must persist sentNote instead of discarding it');
      assert.equal(pinned?.status, 'pending_backfill', 'persisted as pending_backfill so next listen recovers automatically');
      assert.equal(pinned?.mediaUrl, ep1.mediaUrl, 'original private media URL is pinned');
      assert.ok(pinned?.privateSourceHash, 'privateSourceHash is pinned');

      // 2. Feed refresh rotates the signed audio URL path while keeping GUID; next listen after the 15s NETWORK hold recovers.
      fakeNow += 15_000;
      phase = 'recover';
      const rotated = { ...ep1, mediaUrl: 'https://cdn.example.com/sig-path-2/ep.mp3' };
      const recovered = await api.onEpisodeListened(rotated);
      assert.equal(recovered?.status, 'processing');
      assert.equal(recovered?.jobId, 'job-original-lost-res');
      assert.equal(lookupKeys.length, 2);
      assert.equal(lookupKeys[1], lookupKeys[0], 'recovery /lookup MUST probe original private server key first');
      assert.equal(queuedBodies.length, 1, 'must NOT queue a second paid job under rotated path');
    } finally {
      Date.now = origDateNow;
      api.pauseJobPolling();
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it('Astra F4: wallet switch during automatic /lookup persists already-billed ready note while scoping balance to originating wallet', async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    const keyA = SAMPLE_CREDIT_KEY;
    const keyB = `pine_${'e'.repeat(64)}`;
    let releaseLookup: (() => void) | null = null;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/notes/wallet/balance') || url.endsWith('/api/notes/wallet')) {
        return new Response(JSON.stringify({ balanceMicros: 900_000, balanceUsd: 0.9 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/notes/archive/list')) {
        return new Response(JSON.stringify({ items: [], totalBytes: 0, estimatedMonthlyMicros: 0 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/notes/lookup')) {
        await new Promise<void>((resolve) => {
          releaseLookup = resolve;
        });
        return new Response(
          JSON.stringify({
            status: 'ready',
            balanceMicros: 123_000,
            balanceUsd: 0.123,
            note: {
              summary: 'Already billed summary',
              highlights: ['Point 1'],
              tags: ['test'],
              transcript: [{ startSec: 0, endSec: 10, text: 'Hello' }],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const store = h.notesService.usePineNotesStore;
    store.setState({ initialized: true, wallet: { ...fundedWallet, creditKey: keyA }, preferences: autoPrefs });
    const api = store.getState() as unknown as {
      captureEpisodeNow: (input: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<EpisodeNote>;
      restoreCreditKey: (k: string) => Promise<NotesWalletState>;
      pauseJobPolling: () => void;
    };
    const ep = {
      episodeId: 'ep-r2-f4',
      podcastId: 'pod-f4',
      podcastTitle: 'Show',
      episodeTitle: 'Billed Lookup Ep',
      feedUrl: 'https://feeds.example.com/f4.xml',
      episodeGuid: 'guid-r2-f4',
      mediaUrl: 'https://cdn.example.com/f4.mp3',
      durationSec: 1800,
    };
    const epKey = computeEpisodeKey({ feedUrl: ep.feedUrl, guid: ep.episodeGuid });

    try {
      const p = api.captureEpisodeNow(ep, { isAutoCapture: true });
      for (let i = 0; i < 50 && !releaseLookup; i += 1) await new Promise((r) => setImmediate(r));
      assert.ok(releaseLookup);

      // Listener switches to wallet B while wallet A's lookup is in flight.
      await api.restoreCreditKey(keyB);
      assert.equal(store.getState().wallet.creditKey, keyB);
      assert.equal(store.getState().wallet.balanceMicros, 900_000);

      // Wallet A's already-billed ready lookup returns!
      releaseLookup!();
      const result = await p;
      assert.equal(result.status, 'ready', 'already-billed ready lookup hit must NOT be discarded');
      assert.equal(result.summary, 'Already billed summary');
      assert.equal(store.getState().notesByKey[epKey]?.status, 'ready', 'ready note persisted in store');
      assert.equal((await h.notesStorage.NotesStorage.getNoteById(epKey))?.status, 'ready', 'ready note persisted in SQLite');
      assert.equal(store.getState().wallet.creditKey, keyB, 'active wallet stays wallet B');
      assert.equal(store.getState().wallet.balanceMicros, 900_000, 'wallet B balance must NOT be overwritten by wallet A');
    } finally {
      if (releaseLookup) (releaseLookup as () => void)();
      api.pauseJobPolling();
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it('Astra F5: waiting public caller with Skip Private Feeds enabled rejects failed member note instead of queueing private audio', async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    let releaseMemberLookup: (() => void) | null = null;
    const queuedBodies: Record<string, unknown>[] = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith('/api/notes/lookup')) {
        if (!releaseMemberLookup) {
          await new Promise<void>((resolve) => {
            releaseMemberLookup = resolve;
          });
          return new Response(JSON.stringify({ error: 'INVALID_INPUT', message: 'Bad request' }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ status: 'miss' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/notes/queue')) {
        queuedBodies.push(body);
        return new Response(JSON.stringify({ status: 'queued', jobId: 'job-leaked' }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const store = h.notesService.usePineNotesStore;
    store.setState({ initialized: true, wallet: fundedWallet, preferences: { ...autoPrefs, skipPrivateFeeds: false } });
    const api = store.getState() as unknown as {
      captureEpisodeNow: (input: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<EpisodeNote>;
      pauseJobPolling: () => void;
    };

    const memberEp = {
      episodeId: 'ep-r2-f5-mem',
      podcastId: 'pod-mem',
      podcastTitle: 'Show (Members)',
      episodeTitle: 'Shared Ep',
      feedUrl: 'https://feeds.example.com/shared?token=member-secret',
      episodeGuid: 'shared-guid-f5',
      mediaUrl: 'https://cdn.example.com/private-member-audio.mp3',
      durationSec: 3600,
    };
    const publicEp = {
      episodeId: 'ep-r2-f5-pub',
      podcastId: 'pod-pub',
      podcastTitle: 'Show',
      episodeTitle: 'Shared Ep',
      feedUrl: 'https://feeds.example.com/shared',
      episodeGuid: 'shared-guid-f5',
      mediaUrl: 'https://cdn.example.com/public-preview.mp3',
      durationSec: 1800,
    };

    try {
      // 1. Member capture starts lookup.
      const memberP = api.captureEpisodeNow(memberEp);
      for (let i = 0; i < 50 && !releaseMemberLookup; i += 1) await new Promise((r) => setImmediate(r));
      assert.ok(releaseMemberLookup);

      // 2. Listener turns ON Skip Private Feeds and requests the public preview (same local episodeKey).
      store.setState({ preferences: { ...autoPrefs, skipPrivateFeeds: true } });
      const publicP = api.captureEpisodeNow(publicEp);

      // 3. Member lookup fails with HTTP 400 (saves failed member note); public caller resumes.
      releaseMemberLookup!();
      await assert.rejects(() => memberP);
      await assert.rejects(
        () => publicP,
        (err: unknown) =>
          typeof err === 'object' && err !== null && (err as { code?: string }).code === 'INVALID_INPUT'
      );
      assert.equal(queuedBodies.length, 0, 'waiting public caller MUST NOT queue failed member note private audio');
    } finally {
      if (releaseMemberLookup) (releaseMemberLookup as () => void)();
      api.pauseJobPolling();
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it('Astra F6: enabling Skip Private Feeds mid-lookup aborts private capture before /queue', async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    let releaseLookup: (() => void) | null = null;
    let queueCalls = 0;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/notes/lookup')) {
        await new Promise<void>((resolve) => {
          releaseLookup = resolve;
        });
        return new Response(JSON.stringify({ status: 'miss' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/notes/queue')) {
        queueCalls += 1;
        return new Response(JSON.stringify({ status: 'queued', jobId: 'job-priv-leaked' }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const store = h.notesService.usePineNotesStore;
    store.setState({ initialized: true, wallet: fundedWallet, preferences: { ...autoPrefs, skipPrivateFeeds: false } });
    const api = store.getState() as unknown as {
      captureEpisodeNow: (input: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<EpisodeNote>;
      pauseJobPolling: () => void;
    };
    const privEp = {
      episodeId: 'ep-r2-f6',
      podcastId: 'pod-priv-f6',
      podcastTitle: 'Members',
      episodeTitle: 'Private Ep',
      feedUrl: 'https://feeds.example.com/members?token=secret',
      episodeGuid: 'guid-r2-f6',
      mediaUrl: 'https://cdn.example.com/member-f6.mp3',
      durationSec: 1800,
    };

    try {
      // Automatic capture: enabling skipPrivateFeeds mid-lookup aborts cleanly before /queue.
      const autoP = api.captureEpisodeNow(privEp, { isAutoCapture: true });
      for (let i = 0; i < 50 && !releaseLookup; i += 1) await new Promise((r) => setImmediate(r));
      assert.ok(releaseLookup);
      store.setState({ preferences: { ...autoPrefs, skipPrivateFeeds: true } });
      releaseLookup!();
      await autoP;
      assert.equal(queueCalls, 0, 'automatic private capture MUST NOT call /queue after skipPrivateFeeds enabled');

      // Manual capture (without allowPrivateOverride): enabling skipPrivateFeeds mid-lookup blocks before /queue without saving failed.
      releaseLookup = null;
      store.setState({ preferences: { ...autoPrefs, skipPrivateFeeds: false } });
      const manualP = api.captureEpisodeNow(privEp);
      for (let i = 0; i < 50 && !releaseLookup; i += 1) await new Promise((r) => setImmediate(r));
      assert.ok(releaseLookup);
      store.setState({ preferences: { ...autoPrefs, skipPrivateFeeds: true } });
      releaseLookup!();
      await assert.rejects(
        () => manualP,
        (err: unknown) =>
          typeof err === 'object' && err !== null && (err as { code?: string }).code === 'INVALID_INPUT'
      );
      assert.equal(queueCalls, 0, 'manual capture without override MUST NOT call /queue after skipPrivateFeeds enabled');
      const key = computeEpisodeKey({ feedUrl: privEp.feedUrl, guid: privEp.episodeGuid });
      assert.equal(store.getState().notesByKey[key], undefined, 'privacy block before dispatch does not persist a failed note');
    } finally {
      if (releaseLookup) (releaseLookup as () => void)();
      api.pauseJobPolling();
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it('Astra F11: automatic capture honors server Retry-After (numeric and HTTP-date) without blocking manual capture', async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    const origNow = Date.now;
    let fakeNow = FIXED_NOW_MS;
    Date.now = () => fakeNow;
    let lookupCalls = 0;
    let queueCalls = 0;
    let mode: '429_numeric' | '429_date' | 'ok' = '429_numeric';

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/notes/lookup')) {
        lookupCalls += 1;
        return new Response(JSON.stringify({ status: 'miss' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/notes/queue')) {
        queueCalls += 1;
        if (mode === '429_numeric') {
          return new Response(JSON.stringify({ error: 'RATE_LIMITED' }), {
            status: 429,
            headers: { 'content-type': 'application/json', 'retry-after': '120' },
          });
        }
        if (mode === '429_date') {
          const futureDate = new Date(fakeNow + 45_000).toUTCString();
          return new Response(JSON.stringify({ error: 'RATE_LIMITED' }), {
            status: 429,
            headers: { 'content-type': 'application/json', 'retry-after': futureDate },
          });
        }
        return new Response(JSON.stringify({ status: 'queued', jobId: `job-f11-${queueCalls}` }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const store = h.notesService.usePineNotesStore;
    store.setState({ initialized: true, wallet: fundedWallet, preferences: autoPrefs });
    const api = store.getState() as unknown as {
      onEpisodeListened: (input: Record<string, unknown>) => Promise<EpisodeNote | null>;
      captureEpisodeNow: (input: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<EpisodeNote>;
      pauseJobPolling: () => void;
    };
    const ep1 = {
      episodeId: 'ep-r2-f11-1',
      podcastId: 'pod-f11',
      podcastTitle: 'Show',
      episodeTitle: 'Ep 1',
      feedUrl: 'https://feeds.example.com/f11.xml',
      episodeGuid: 'guid-r2-f11-1',
      mediaUrl: 'https://cdn.example.com/f11-1.mp3',
      durationSec: 1800,
    };
    const ep2 = {
      ...ep1,
      episodeId: 'ep-r2-f11-2',
      episodeGuid: 'guid-r2-f11-2',
      mediaUrl: 'https://cdn.example.com/f11-2.mp3',
    };

    try {
      // 1. 429 with numeric Retry-After: 120 holds automatic capture for 120s (and stores no note).
      assert.equal(await api.onEpisodeListened(ep1), null);
      assert.equal(lookupCalls, 1);
      assert.equal(queueCalls, 1);
      assert.equal(store.getState().notesByKey[computeEpisodeKey({ feedUrl: ep1.feedUrl, guid: ep1.episodeGuid })], undefined);

      // Immediate replay of ep1 and ep2 during cooldown sends ZERO requests.
      mode = 'ok';
      assert.equal(await api.onEpisodeListened(ep1), null);
      assert.equal(await api.onEpisodeListened(ep2), null);
      assert.equal(lookupCalls, 1, 'automatic replays must honor Retry-After: 120');
      assert.equal(queueCalls, 1);

      // Manual tap during cooldown STILL runs!
      const manual = await api.captureEpisodeNow(ep2);
      assert.equal(manual.status, 'queued');
      assert.equal(lookupCalls, 2);
      assert.equal(queueCalls, 2);

      // 119s later: still held for automatic capture.
      fakeNow += 119_000;
      assert.equal(await api.onEpisodeListened(ep1), null);
      assert.equal(lookupCalls, 2);

      // 120s elapsed: hold expired; test HTTP-date Retry-After (+45s)!
      fakeNow += 1_000;
      mode = '429_date';
      assert.equal(await api.onEpisodeListened(ep1), null);
      assert.equal(lookupCalls, 3);
      assert.equal(queueCalls, 3);

      mode = 'ok';
      fakeNow += 44_000;
      assert.equal(await api.onEpisodeListened(ep1), null);
      assert.equal(lookupCalls, 3, 'HTTP-date Retry-After holds for 45s');

      fakeNow += 1_000;
      const captured = await api.onEpisodeListened(ep1);
      assert.equal(captured?.status, 'queued');
      assert.equal(lookupCalls, 4);
      assert.equal(queueCalls, 4);

      // Verify per-episode 500 hold (default 15s) blocks that episode without blocking another episode,
      // and disconnectCreditKey clears active holds cleanly.
      const ep3 = { ...ep1, episodeId: 'ep-r2-f11-3', episodeGuid: 'guid-r2-f11-3', mediaUrl: 'https://cdn.example.com/f11-3.mp3' };
      const ep4 = { ...ep1, episodeId: 'ep-r2-f11-4', episodeGuid: 'guid-r2-f11-4', mediaUrl: 'https://cdn.example.com/f11-4.mp3' };
      const prevFetch = globalThis.fetch;
      let f500Lookups = 0;
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/notes/lookup')) {
          f500Lookups += 1;
          if (f500Lookups === 1) {
            return new Response(JSON.stringify({ error: 'SERVER_ERROR' }), {
              status: 500,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ status: 'miss' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.endsWith('/api/notes/queue')) {
          return new Response(JSON.stringify({ status: 'queued', jobId: 'job-f11-ep4' }), {
            status: 202,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }) as typeof fetch;
      try {
        assert.equal(await api.onEpisodeListened(ep3), null);
        assert.equal(f500Lookups, 1);
        // Immediate replay of ep3 is held for default 15s.
        assert.equal(await api.onEpisodeListened(ep3), null);
        assert.equal(f500Lookups, 1, 'HTTP 500 without Retry-After holds failing episode for default 15s');
        // Different episode ep4 is NOT blocked by ep3's per-episode 500 hold!
        const ep4Res = await api.onEpisodeListened(ep4);
        assert.equal(ep4Res?.status, 'queued');
        assert.equal(f500Lookups, 2, 'per-episode 500 hold does not block other episodes');
      } finally {
        globalThis.fetch = prevFetch;
      }
    } finally {
      Date.now = origNow;
      api.pauseJobPolling();
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it('Carbon Phase 2 Blocker 1: offline 120s trigger does not burn notesNotifiedEpisodeIds and in-place resume retries online', async () => {
    const storeSrc = fs.readFileSync(
      path.resolve(__dirname, '../../../src/store/usePineStore.ts'),
      'utf8'
    );
    const triggerStart = storeSrc.indexOf('const triggerPineNotesCapture = ');
    const triggerEnd = storeSrc.indexOf('const flushSmartSpeedSaved = ', triggerStart);
    assert.ok(triggerStart !== -1 && triggerEnd > triggerStart);
    const triggerFn = storeSrc.slice(triggerStart, triggerEnd);
    const offlineGuardIdx = triggerFn.indexOf("if (get().networkBlockKind === 'offline') return;");
    const addNotifiedIdx = triggerFn.indexOf('notesNotifiedEpisodeIds.add(episode.id);');
    assert.ok(
      offlineGuardIdx !== -1 && addNotifiedIdx !== -1 && offlineGuardIdx < addNotifiedIdx,
      'triggerPineNotesCapture must check offline BEFORE adding to notesNotifiedEpisodeIds'
    );

    // In-place resume (`togglePlayPause` both local-switch and direct play) and `external_resume` clear `notesNotifiedEpisodeIds`.
    const extStart = storeSrc.indexOf("if (transition !== 'external_resume') return;");
    const extEnd = storeSrc.indexOf('audioController.setSmartSpeedListener', extStart);
    assert.ok(extStart !== -1 && extEnd > extStart);
    assert.ok(
      storeSrc.slice(extStart, extEnd).includes('notesNotifiedEpisodeIds.delete(ep.id);'),
      'external_resume must clear notesNotifiedEpisodeIds so online resume retries Automatic Notes'
    );

    const toggleStart = storeSrc.indexOf("if (switchResult === 'switched') {");
    const toggleEnd = storeSrc.indexOf('audioController.play();', toggleStart);
    assert.ok(toggleStart !== -1 && toggleEnd > toggleStart);
    const toggleSlice = storeSrc.slice(toggleStart, toggleEnd);
    assert.equal(
      toggleSlice.split('notesNotifiedEpisodeIds.delete(epId);').length - 1,
      2,
      'togglePlayPause must clear notesNotifiedEpisodeIds on both local-switch resume and standard in-place resume'
    );

    // Also verify onEpisodeListened returns null (not an unpersisted baseNote) when aborted mid-flight.
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    let releaseLookup: (() => void) | null = null;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/notes/lookup')) {
        await new Promise<void>((resolve) => {
          releaseLookup = resolve;
        });
        return new Response(JSON.stringify({ status: 'miss' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const store = h.notesService.usePineNotesStore;
    store.setState({ initialized: true, wallet: fundedWallet, preferences: autoPrefs });
    const api = store.getState() as unknown as {
      onEpisodeListened: (input: Record<string, unknown>) => Promise<EpisodeNote | null>;
      pauseJobPolling: () => void;
    };
    const ep = {
      episodeId: 'ep-r2-b1',
      podcastId: 'pod-b1',
      podcastTitle: 'Show',
      episodeTitle: 'Abort Null Ep',
      feedUrl: 'https://feeds.example.com/b1.xml',
      episodeGuid: 'guid-r2-b1',
      mediaUrl: 'https://cdn.example.com/b1.mp3',
      durationSec: 1800,
    };

    try {
      const p = api.onEpisodeListened(ep);
      for (let i = 0; i < 50 && !releaseLookup; i += 1) await new Promise((r) => setImmediate(r));
      assert.ok(releaseLookup);
      store.setState({ preferences: { ...autoPrefs, autoCaptureListened: false } });
      releaseLookup!();
      const res = await p;
      assert.equal(res, null, 'mid-flight aborted onEpisodeListened must return null, never a phantom unpersisted baseNote');
    } finally {
      if (releaseLookup) (releaseLookup as () => void)();
      api.pauseJobPolling();
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it('Carbon Phase 2 Blocker 2: wallet switch mid-/queue never stores Wallet A jobId or polls/bills Wallet B', async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    const keyA = SAMPLE_CREDIT_KEY;
    const keyB = `pine_${'d'.repeat(64)}`;
    let releaseQueue: (() => void) | null = null;
    const polledUrls: { url: string; auth: string }[] = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      if (url.endsWith('/api/notes/wallet/balance') || url.endsWith('/api/notes/wallet')) {
        return new Response(JSON.stringify({ balanceMicros: 800_000, balanceUsd: 0.8 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/notes/archive/list')) {
        return new Response(JSON.stringify({ items: [], totalBytes: 0, estimatedMonthlyMicros: 0 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/notes/lookup')) {
        return new Response(JSON.stringify({ status: 'miss' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/notes/queue')) {
        await new Promise<void>((resolve) => {
          releaseQueue = resolve;
        });
        return new Response(JSON.stringify({ status: 'queued', jobId: 'job-owned-by-wallet-A' }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/api/notes/jobs/')) {
        polledUrls.push({ url, auth });
        return new Response(JSON.stringify({ status: 'processing', jobId: 'job-owned-by-wallet-A' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const store = h.notesService.usePineNotesStore;
    store.setState({ initialized: true, wallet: { ...fundedWallet, creditKey: keyA }, preferences: autoPrefs });
    const api = store.getState() as unknown as {
      captureEpisodeNow: (input: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<EpisodeNote>;
      restoreCreditKey: (k: string) => Promise<NotesWalletState>;
      pollPendingJobs: () => Promise<{ completed: number; failed: number }>;
      pauseJobPolling: () => void;
    };
    const ep = {
      episodeId: 'ep-r2-b2',
      podcastId: 'pod-b2',
      podcastTitle: 'Members Show',
      episodeTitle: 'Wallet Switch Queue Ep',
      feedUrl: 'https://members.example.com/b2.xml?token=secret',
      episodeGuid: 'guid-r2-b2',
      mediaUrl: 'https://cdn.example.com/sig-a/b2.mp3',
      durationSec: 1800,
    };
    const epKey = computeEpisodeKey({ feedUrl: ep.feedUrl, guid: ep.episodeGuid });

    try {
      // 1. Wallet A starts capture -> lookup misses -> `/queue` is dispatched under Wallet A.
      const p = api.captureEpisodeNow(ep, { isAutoCapture: true });
      for (let i = 0; i < 50 && !releaseQueue; i += 1) await new Promise((r) => setImmediate(r));
      assert.ok(releaseQueue, '/queue dispatched under Wallet A');

      // 2. While Wallet A's `/queue` is in flight, listener switches to Wallet B.
      await api.restoreCreditKey(keyB);
      assert.equal(store.getState().wallet.creditKey, keyB);

      // 3. Wallet A's `/queue` responds `{ status: 'queued', jobId: 'job-owned-by-wallet-A' }`.
      releaseQueue!();
      await p;

      const saved = store.getState().notesByKey[epKey];
      assert.ok(saved, 'pinned note persisted as pending_backfill to preserve original server key');
      assert.equal(saved?.status, 'pending_backfill', 'must NOT save status queued under Wallet B');
      assert.equal(saved?.jobId, undefined, 'must NOT save Wallet A jobId under Wallet B');
      assert.equal(saved?.mediaUrl, ep.mediaUrl, 'original private mediaUrl stays pinned');
      assert.ok(saved?.privateSourceHash, 'original privateSourceHash stays pinned');

      // 4. Polling under Wallet B MUST NOT touch Wallet A's jobId!
      await api.pollPendingJobs();
      assert.equal(polledUrls.length, 0, 'pollPendingJobs under Wallet B must NEVER poll Wallet A jobId');
    } finally {
      if (releaseQueue) (releaseQueue as () => void)();
      api.pauseJobPolling();
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it('Final-check Neon F1 (HIGH): manual or manual-joined capture aborts before /queue and fallback /lookup after mid-lookup wallet switch or disconnect', async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    const keyA = SAMPLE_CREDIT_KEY;
    const keyB = `pine_${'e'.repeat(64)}`;
    let releaseLookup: (() => void) | null = null;
    const lookupAuths: string[] = [];
    const queueAuths: string[] = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      if (url.endsWith('/api/notes/wallet/balance') || url.endsWith('/api/notes/wallet')) {
        return new Response(JSON.stringify({ balanceMicros: 800_000, balanceUsd: 0.8 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/notes/archive/list')) {
        return new Response(JSON.stringify({ items: [], totalBytes: 0, estimatedMonthlyMicros: 0 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/notes/lookup')) {
        lookupAuths.push(auth);
        await new Promise<void>((resolve) => {
          releaseLookup = resolve;
        });
        return new Response(JSON.stringify({ status: 'miss' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/notes/queue')) {
        queueAuths.push(auth);
        return new Response(JSON.stringify({ status: 'queued', jobId: 'job-billed-old-wallet' }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const store = h.notesService.usePineNotesStore;
    store.setState({ initialized: true, wallet: { ...fundedWallet, creditKey: keyA }, preferences: autoPrefs, lastError: null });
    const api = store.getState() as unknown as {
      captureEpisodeNow: (input: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<EpisodeNote>;
      runBackfillForPending: () => Promise<{ readyCount: number; queuedCount: number; stoppedForCredits: boolean; stoppedForOutage: boolean; failedCount: number }>;
      restoreCreditKey: (k: string) => Promise<NotesWalletState>;
      disconnectCreditKey: () => Promise<void>;
      pauseJobPolling: () => void;
    };
    const ep = {
      episodeId: 'ep-fc-f1',
      podcastId: 'pod-fc-f1',
      podcastTitle: 'Show',
      episodeTitle: 'Manual Switch Mid-Lookup',
      feedUrl: 'https://feeds.example.com/fc-f1.xml',
      episodeGuid: 'guid-fc-f1',
      mediaUrl: 'https://cdn.example.com/fc-f1.mp3',
      durationSec: 1800,
    };
    const epKey1 = computeEpisodeKey({ feedUrl: ep.feedUrl, guid: ep.episodeGuid });

    try {
      // Case 1: Manual capture starts /lookup under Wallet A; listener switches to Wallet B before /lookup misses.
      const manualP = api.captureEpisodeNow(ep);
      for (let i = 0; i < 50 && !releaseLookup; i += 1) await new Promise((r) => setImmediate(r));
      assert.ok(releaseLookup, 'initial /lookup dispatched');
      await api.restoreCreditKey(keyB);
      releaseLookup!();
      releaseLookup = null;
      await assert.rejects(manualP, /wallet changed/i, 'manual abort must reject cleanly instead of resolving a phantom baseNote');

      assert.equal(queueAuths.length, 0, 'manual capture MUST NOT bill old Wallet A on /queue after wallet switch');
      assert.equal(lookupAuths.length, 1, 'no fallback /lookup under old wallet');
      assert.equal(store.getState().notesByKey[epKey1], undefined, 'manual wallet-change abort must NOT persist a failed note');
      assert.equal(store.getState().lastError, null, 'manual wallet-change abort must NOT pollute lastError');

      // Case 2: Auto capture joined by manual tap under Wallet B; listener disconnects Wallet B before /lookup misses.
      const ep2 = { ...ep, episodeId: 'ep-fc-f1-2', episodeGuid: 'guid-fc-f1-2' };
      const epKey2 = computeEpisodeKey({ feedUrl: ep2.feedUrl, guid: ep2.episodeGuid });
      const autoP = api.captureEpisodeNow(ep2, { isAutoCapture: true });
      const joinedManualP = api.captureEpisodeNow(ep2);
      for (let i = 0; i < 50 && !releaseLookup; i += 1) await new Promise((r) => setImmediate(r));
      assert.ok(releaseLookup);
      await api.disconnectCreditKey();
      releaseLookup!();
      releaseLookup = null;
      await assert.rejects(autoP, /wallet changed/i);
      await assert.rejects(joinedManualP, /wallet changed/i);

      assert.equal(queueAuths.length, 0, 'manual-joined capture MUST NOT bill disconnected Wallet B on /queue');
      assert.equal(store.getState().notesByKey[epKey2], undefined, 'manual-joined wallet-change abort must NOT persist a failed note');

      // Case 3: runBackfillForPending stops cleanly without incrementing failedCount on mid-lookup wallet switch.
      store.setState({ wallet: { ...fundedWallet, creditKey: keyA }, lastError: null });
      const pending1 = createLocalEpisodeNoteStub({ ...ep, episodeId: 'ep-bf-1', episodeGuid: 'guid-bf-1', status: 'pending_backfill' });
      const pending2 = createLocalEpisodeNoteStub({ ...ep, episodeId: 'ep-bf-2', episodeGuid: 'guid-bf-2', status: 'pending_backfill' });
      await h.notesStorage.NotesStorage.upsertNote(pending1);
      await h.notesStorage.NotesStorage.upsertNote(pending2);
      store.setState({
        notes: [pending1, pending2],
        notesByKey: { [pending1.episodeKey]: pending1, [pending2.episodeKey]: pending2 },
      });
      const bfP = api.runBackfillForPending();
      for (let i = 0; i < 50 && !releaseLookup; i += 1) await new Promise((r) => setImmediate(r));
      assert.ok(releaseLookup);
      await api.restoreCreditKey(keyB);
      releaseLookup!();
      releaseLookup = null;
      const bfRes = await bfP;
      assert.equal(bfRes.failedCount, 0, 'runBackfillForPending must break without incrementing failedCount on wallet change');
      assert.equal(lookupAuths.length, 3, 'runBackfillForPending must not continue looping to pending2 after wallet switch');
      assert.equal(queueAuths.length, 0);
    } finally {
      if (releaseLookup) (releaseLookup as () => void)();
      api.pauseJobPolling();
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it('Final-check Neon F2 (HIGH): wallet switch during computeLocalFileAudioHash binds Wallet B atomically and keeps Wallet B paid jobId', async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    const keyA = SAMPLE_CREDIT_KEY;
    const keyB = `pine_${'f'.repeat(64)}`;
    let releaseHash: (() => void) | null = null;
    const queueAuths: string[] = [];

    const notesStorageMod = h.notesStorage as unknown as {
      computeLocalFileAudioHash: (path: string) => Promise<string | undefined>;
    };
    const origHash = notesStorageMod.computeLocalFileAudioHash;
    notesStorageMod.computeLocalFileAudioHash = async () => {
      await new Promise<void>((resolve) => {
        releaseHash = resolve;
      });
      return `spruce-audio-fp-v1:${'a'.repeat(64)}`;
    };

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      if (url.endsWith('/api/notes/wallet/balance') || url.endsWith('/api/notes/wallet')) {
        return new Response(JSON.stringify({ balanceMicros: 900_000, balanceUsd: 0.9 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/notes/archive/list')) {
        return new Response(JSON.stringify({ items: [], totalBytes: 0, estimatedMonthlyMicros: 0 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/notes/lookup')) {
        return new Response(JSON.stringify({ status: 'miss' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/notes/queue')) {
        queueAuths.push(auth);
        return new Response(JSON.stringify({ status: 'queued', jobId: 'job-wallet-B' }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const store = h.notesService.usePineNotesStore;
    store.setState({ initialized: true, wallet: { ...fundedWallet, creditKey: keyA }, preferences: autoPrefs });
    const api = store.getState() as unknown as {
      captureEpisodeNow: (input: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<EpisodeNote>;
      restoreCreditKey: (k: string) => Promise<NotesWalletState>;
      pauseJobPolling: () => void;
    };
    const ep = {
      episodeId: 'ep-fc-f2',
      podcastId: 'pod-fc-f2',
      podcastTitle: 'Show',
      episodeTitle: 'Switch During Hash Ep',
      feedUrl: 'https://feeds.example.com/fc-f2.xml',
      episodeGuid: 'guid-fc-f2',
      mediaUrl: 'https://cdn.example.com/fc-f2.mp3',
      localFilePath: 'file:///tmp/ep-fc-f2.mp3',
      durationSec: 1800,
    };
    const epKey = computeEpisodeKey({ feedUrl: ep.feedUrl, guid: ep.episodeGuid });

    try {
      const p = api.captureEpisodeNow(ep);
      for (let i = 0; i < 50 && !releaseHash; i += 1) await new Promise((r) => setImmediate(r));
      assert.ok(releaseHash, 'capture paused inside computeLocalFileAudioHash');

      // Switch to Wallet B while local audio hashing is in flight.
      await api.restoreCreditKey(keyB);
      assert.equal(store.getState().wallet.creditKey, keyB);

      releaseHash!();
      releaseHash = null;
      const result = await p;

      assert.equal(queueAuths.length, 1);
      assert.equal(queueAuths[0], `Bearer ${keyB}`, '/queue billed active Wallet B');
      const saved = store.getState().notesByKey[epKey];
      assert.equal(result.status, 'queued');
      assert.equal(result.jobId, 'job-wallet-B');
      assert.equal(saved?.status, 'queued', 'Wallet B paid job must stay queued (not falsely stripped to pending_backfill)');
      assert.equal(saved?.jobId, 'job-wallet-B', 'Wallet B paid jobId must be preserved for polling');
    } finally {
      if (releaseHash) (releaseHash as () => void)();
      notesStorageMod.computeLocalFileAudioHash = origHash;
      api.pauseJobPolling();
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it('Final-check Neon F3 / Carbon F1 (MEDIUM): NETWORK auto-capture records cooldown hold, onEpisodeListened reports transient deferral, and completion retries', async () => {
    const storeSrc = fs.readFileSync(
      path.resolve(__dirname, '../../../src/store/usePineStore.ts'),
      'utf8'
    );
    const triggerStart = storeSrc.indexOf('const triggerPineNotesCapture = ');
    const triggerEnd = storeSrc.indexOf('const flushSmartSpeedSaved = ', triggerStart);
    assert.ok(triggerStart !== -1 && triggerEnd > triggerStart);
    const triggerFn = storeSrc.slice(triggerStart, triggerEnd);
    assert.ok(
      triggerFn.includes('onTransientDefer'),
      'triggerPineNotesCapture must pass onTransientDefer so transient auto-capture deferral releases notesNotifiedEpisodeIds gated by cooldown'
    );

    const finishedStart = storeSrc.indexOf('const recordEpisodeFinished = ');
    const finishedEnd = storeSrc.indexOf('const handleEpisodeCompleted = ', finishedStart);
    assert.ok(finishedStart !== -1 && finishedEnd > finishedStart);
    const finishedFn = storeSrc.slice(finishedStart, finishedEnd);
    const deleteIdx = finishedFn.indexOf('notesNotifiedEpisodeIds.delete(episode.id);');
    const triggerCallIdx = finishedFn.indexOf('triggerPineNotesCapture(episode, podcast);');
    assert.ok(
      deleteIdx !== -1 && triggerCallIdx !== -1 && deleteIdx < triggerCallIdx,
      'recordEpisodeFinished must clear notesNotifiedEpisodeIds before calling triggerPineNotesCapture'
    );

    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    let lookupCalls = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/notes/lookup')) {
        lookupCalls += 1;
        throw new TypeError('Network request failed');
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const store = h.notesService.usePineNotesStore;
    store.setState({ initialized: true, wallet: fundedWallet, preferences: autoPrefs });
    const api = store.getState() as unknown as {
      onEpisodeListened: (
        input: Record<string, unknown>,
        opts?: { onTransientDefer?: (retryAfterMs: number) => void }
      ) => Promise<EpisodeNote | null>;
      pauseJobPolling: () => void;
    };
    const ep = {
      episodeId: 'ep-fc-f3',
      podcastId: 'pod-fc-f3',
      podcastTitle: 'Show',
      episodeTitle: 'Transient Network Ep',
      feedUrl: 'https://feeds.example.com/fc-f3.xml',
      episodeGuid: 'guid-fc-f3',
      mediaUrl: 'https://cdn.example.com/fc-f3.mp3',
      durationSec: 1800,
    };

    try {
      const deferTimes: number[] = [];
      const before = Date.now();
      const first = await api.onEpisodeListened(ep, {
        onTransientDefer: (ms) => deferTimes.push(ms),
      });
      assert.equal(first, null);
      assert.equal(lookupCalls, 1);
      assert.equal(deferTimes.length, 1, 'NETWORK failure must report transient deferral');
      assert.ok(
        deferTimes[0] >= before + 10_000,
        `NETWORK failure must record bounded per-episode hold (~15s), got ${deferTimes[0] - before}ms`
      );

      // Immediate retry while held must NOT issue another fetch and must still report the hold timestamp.
      const second = await api.onEpisodeListened(ep, {
        onTransientDefer: (ms) => deferTimes.push(ms),
      });
      assert.equal(second, null);
      assert.equal(lookupCalls, 1, 'active NETWORK hold must suppress busy-loop fetches');
      assert.equal(deferTimes.length, 2, 'active hold must report transient deferral');
      assert.ok(deferTimes[1] >= before + 10_000);
    } finally {
      api.pauseJobPolling();
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });

  it('Final-check Carbon F2 (LOW): manual capture arriving during error-persistence SQLite write does not join the dying rejection', async () => {
    const h = createNotesRuntimeHarness();
    const origFetch = globalThis.fetch;
    let lookupCalls = 0;
    let releaseUpsert: (() => void) | null = null;
    let pausedOnce = false;

    const origUpsert = h.notesStorage.NotesStorage.upsertNote.bind(h.notesStorage.NotesStorage);
    h.notesStorage.NotesStorage.upsertNote = async (note, others) => {
      if (!pausedOnce && note.status === 'failed') {
        pausedOnce = true;
        await new Promise<void>((resolve) => {
          releaseUpsert = resolve;
        });
      }
      return origUpsert(note, others);
    };

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/notes/lookup')) {
        lookupCalls += 1;
        if (lookupCalls === 1) {
          return new Response(JSON.stringify({ error: 'Bad request' }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            status: 'ready',
            note: {
              summary: 'Recovered summary',
              keyTakeaways: ['Takeaway 1'],
              notesMarkdown: '# Recovered',
              transcriptText: 'Transcript',
              adSegments: [],
              possibleAdSegments: [],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const store = h.notesService.usePineNotesStore;
    store.setState({ initialized: true, wallet: fundedWallet, preferences: autoPrefs });
    const api = store.getState() as unknown as {
      captureEpisodeNow: (input: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<EpisodeNote>;
      pauseJobPolling: () => void;
    };
    const ep = {
      episodeId: 'ep-fc-c2',
      podcastId: 'pod-fc-c2',
      podcastTitle: 'Show',
      episodeTitle: 'Dying Catch Join Ep',
      feedUrl: 'https://feeds.example.com/fc-c2.xml',
      episodeGuid: 'guid-fc-c2',
      mediaUrl: 'https://cdn.example.com/fc-c2.mp3',
      durationSec: 1800,
    };

    try {
      const autoP = api.captureEpisodeNow(ep, { isAutoCapture: true });
      for (let i = 0; i < 50 && !releaseUpsert; i += 1) await new Promise((r) => setImmediate(r));
      assert.ok(releaseUpsert, 'auto capture suspended in catch while persisting failed note');

      // Manual tap arrives with identical joinKey while auto capture is persisting its failure!
      const manualP = api.captureEpisodeNow(ep);

      releaseUpsert!();
      releaseUpsert = null;

      await assert.rejects(autoP, /Bad request/);
      const manualResult = await manualP;
      assert.equal(manualResult.status, 'ready', 'manual capture must serialize behind dying failure and run a fresh lookup');
      assert.equal(lookupCalls, 2);
    } finally {
      if (releaseUpsert) (releaseUpsert as () => void)();
      h.notesStorage.NotesStorage.upsertNote = origUpsert;
      api.pauseJobPolling();
      globalThis.fetch = origFetch;
      h.cleanup();
    }
  });
});

describe('playOrRedownloadFromNote private media link guard', () => {
  it('refuses external open for private feed/media links when episode aged off and gives plain-words guidance', async () => {
    const h = createNotesRuntimeHarness();
    try {
      const privateFeed = 'https://www.patreon.com/rss/creator?auth=SUB_SECRET_123';
      const privateMedia = 'https://cdn.example.com/private-ep.mp3?token=MEDIA_SECRET_456';
      h.pineStoreState.podcasts = [
        { id: 'pod-priv', title: 'Member Show', feedUrl: privateFeed, settings: {} },
      ];
      h.pineStoreState.episodes = [];
      const note = makeSampleNote({
        podcastId: 'pod-priv',
        podcastTitle: 'Member Show',
        feedUrl: privateFeed,
        mediaUrl: privateMedia,
        durationSec: 1200,
      });

      const playRes = await h.notesService.playOrRedownloadFromNote(note, { mode: 'play' });
      const dlRes = await h.notesService.playOrRedownloadFromNote(note, { mode: 'download' });
      const clipRes = await h.notesService.playClipFromNote(note, 10, 40);

      assert.deepEqual(h.openedUrls, [], 'private media URL must never be passed to Linking.openURL');
      for (const res of [playRes, dlRes, clipRes]) {
        assert.equal(res.action, 'private_link_refused');
        assert.ok(res.message && res.message.length > 20, 'must return plain-words guidance');
        assert.match(res.message!, /private/i);
        assert.match(res.message!, /browser/i);
        assert.match(res.message!, /Archive|Spruce/i);
        assert.ok(!res.message!.includes('SUB_SECRET_123'), 'must never leak feed token in message');
        assert.ok(!res.message!.includes('MEDIA_SECRET_456'), 'must never leak media token in message');
      }
    } finally {
      h.cleanup();
    }
  });

  it('detects an authenticated library show (subscribed or hidden) even when note URLs look public', async () => {
    const h = createNotesRuntimeHarness();
    try {
      const feedUrl = 'https://feeds.example.com/members.xml';
      const mediaUrl = 'https://cdn.example.com/members-ep1.mp3';
      const note = makeSampleNote({
        podcastId: 'pod-auth',
        podcastTitle: 'Password Show',
        feedUrl,
        mediaUrl,
        isPrivateFeed: undefined,
      });

      // 1. Subscribed authenticated show whose episode aged off the feed
      h.pineStoreState.podcasts = [
        {
          id: 'pod-auth',
          title: 'Password Show',
          feedUrl,
          settings: { username: 'alice', hasPassword: true },
        },
      ];
      h.pineStoreState.episodes = [];

      const subscribedRes = await h.notesService.playOrRedownloadFromNote(note, { mode: 'play' });
      assert.deepEqual(h.openedUrls, []);
      assert.equal(subscribedRes.action, 'private_link_refused');
      assert.match(subscribedRes.message ?? '', /private/i);

      // 2. Hidden (`notSubscribed: true`) authenticated show
      h.pineStoreState.podcasts = [
        {
          id: 'pod-auth',
          title: 'Password Show',
          feedUrl,
          notSubscribed: true,
          settings: { hasPassword: true },
        },
      ];
      h.pineStoreState.subscribeToFeed = async () => {
        throw new Error('401 Unauthorized');
      };

      const promptRes = await h.notesService.playOrRedownloadFromNote(note, { mode: 'play' });
      assert.equal(promptRes.action, 'needs_resubscribe');
      assert.ok(
        !/stream the original audio url directly/i.test(promptRes.message ?? ''),
        'private needs_resubscribe message must not offer external streaming'
      );
      assert.match(promptRes.message ?? '', /private/i);
      assert.deepEqual(h.openedUrls, []);

      const retryRes = await h.notesService.playOrRedownloadFromNote(note, {
        mode: 'play',
        allowResubscribe: true,
      });
      assert.deepEqual(h.openedUrls, []);
      assert.equal(retryRes.action, 'private_link_refused');
      assert.match(retryRes.message ?? '', /Archive/i);
    } finally {
      h.cleanup();
    }
  });

  it('refuses external open for isPrivateFeed, privateSourceHash, token mediaUrl, and imported media notes', async () => {
    const h = createNotesRuntimeHarness();
    try {
      h.pineStoreState.podcasts = [];
      h.pineStoreState.episodes = [];
      h.pineStoreState.subscribeToFeed = async () => {
        throw new Error('401 Unauthorized');
      };

      // Unsubscribed note marked isPrivateFeed: true with public-looking URLs
      const flaggedPrivate = makeSampleNote({
        feedUrl: 'https://feeds.example.com/subscribers.xml',
        mediaUrl: 'https://cdn.example.com/ep-auth.mp3',
        isPrivateFeed: true,
      });
      const first = await h.notesService.playOrRedownloadFromNote(flaggedPrivate, { mode: 'download' });
      assert.equal(first.action, 'needs_resubscribe');
      assert.ok(!/stream the original audio url directly/i.test(first.message ?? ''));
      const second = await h.notesService.playOrRedownloadFromNote(flaggedPrivate, {
        mode: 'download',
        allowResubscribe: true,
      });
      assert.equal(second.action, 'private_link_refused');
      assert.match(second.message ?? '', /re-subscribe|Archive/i);

      // Note carrying privateSourceHash without isPrivateFeed
      const hashedOnly = makeSampleNote({
        feedUrl: 'https://feeds.example.com/subscribers.xml',
        mediaUrl: 'https://cdn.example.com/ep-hashed.mp3',
        isPrivateFeed: undefined,
        privateSourceHash: 'a'.repeat(64),
      });
      const hashedRes = await h.notesService.playOrRedownloadFromNote(hashedOnly, {
        mode: 'play',
        allowResubscribe: true,
      });
      assert.equal(hashedRes.action, 'private_link_refused');

      // Token query param on mediaUrl alone
      const tokenMedia = makeSampleNote({
        feedUrl: 'https://feeds.example.com/show.xml',
        mediaUrl: 'https://cdn.example.com/ep.mp3?sig=TOPSECRET',
      });
      h.pineStoreState.podcasts = [
        { id: 'pod-pub-shape', title: 'Show', feedUrl: tokenMedia.feedUrl, settings: {} },
      ];
      const tokenMediaRes = await h.notesService.playOrRedownloadFromNote(tokenMedia, { mode: 'play' });
      assert.equal(tokenMediaRes.action, 'private_link_refused');

      // Access that only the shared media rule knows: signed storage links, private paths, member hosts
      for (const mediaUrl of [
        'https://cdn.example.com/ep.mp3?X-Amz-Signature=abc',
        'https://cdn.example.com/private/ep.mp3',
        'https://www.patreon.com/posts/123.mp3',
      ]) {
        const res = await h.notesService.playOrRedownloadFromNote({ ...tokenMedia, mediaUrl }, { mode: 'play' });
        assert.equal(res.action, 'private_link_refused', mediaUrl);
      }

      // Imported media feedUrl must not offer RSS resubscribe and must never open externally
      h.pineStoreState.podcasts = [];
      const importedNote = makeSampleNote({
        feedUrl: 'pine://imported-media',
        mediaUrl: 'https://cdn.example.com/imported-copy.mp3',
      });
      const importedRes = await h.notesService.playOrRedownloadFromNote(importedNote, { mode: 'play' });
      assert.equal(importedRes.action, 'private_link_refused');

      assert.deepEqual(h.openedUrls, [], 'none of the private variants may call Linking.openURL');
    } finally {
      h.cleanup();
    }
  });

  it('keeps existing Linking.openURL fallback and needs_resubscribe wording for public notes', async () => {
    const h = createNotesRuntimeHarness();
    try {
      const publicFeed = 'https://feeds.example.com/public.xml';
      const publicMedia = 'https://cdn.example.com/public-ep.mp3';
      const note = makeSampleNote({
        podcastTitle: 'Public Show',
        feedUrl: publicFeed,
        mediaUrl: publicMedia,
      });
      h.pineStoreState.podcasts = [];
      h.pineStoreState.episodes = [];

      // Unsubscribed public note still prompts with original wording
      const prompt = await h.notesService.playOrRedownloadFromNote(note, { mode: 'play' });
      assert.equal(prompt.action, 'needs_resubscribe');
      assert.match(prompt.message ?? '', /stream the original audio URL directly/i);
      assert.deepEqual(h.openedUrls, []);

      // After allowResubscribe retry when episode aged off, public note still opens externally
      const retry = await h.notesService.playOrRedownloadFromNote(note, {
        mode: 'play',
        allowResubscribe: true,
      });
      assert.equal(retry.action, 'opened_stream_url');
      assert.deepEqual(h.openedUrls, [publicMedia]);

      // Subscribed public show whose episode aged off also keeps Linking.openURL behavior
      h.openedUrls.length = 0;
      h.pineStoreState.podcasts = [{ id: 'pod-pub', title: 'Public Show', feedUrl: publicFeed, settings: {} }];
      const agedOff = await h.notesService.playOrRedownloadFromNote(note, { mode: 'play' });
      assert.equal(agedOff.action, 'opened_stream_url');
      assert.deepEqual(h.openedUrls, [publicMedia]);
    } finally {
      h.cleanup();
    }
  });

  it('returns superseded without opening externally when listener starts another play during private refresh', async () => {
    const h = createNotesRuntimeHarness();
    try {
      const privateFeed = 'https://www.patreon.com/rss/creator?auth=SUB_SECRET';
      h.pineStoreState.podcasts = [{ id: 'pod-p', title: 'Member Show', feedUrl: privateFeed, settings: {} }];
      h.pineStoreState.episodes = [];
      h.pineStoreState.refreshPodcast = async () => {
        h.bumpPlayIntent();
      };
      const note = makeSampleNote({
        feedUrl: privateFeed,
        mediaUrl: 'https://cdn.example.com/private.mp3?token=SECRET',
      });

      const res = await h.notesService.playOrRedownloadFromNote(note, { mode: 'play' });
      assert.equal(res.action, 'superseded');
      assert.deepEqual(h.openedUrls, []);
    } finally {
      h.cleanup();
    }
  });

  it('surfaces plain-words refusal alert in useNoteActions (normal + allowResubscribe retry + playClip) and note/[id].tsx', async () => {
    const h = createNotesRuntimeHarness();
    try {
      const { useNoteActions } = h.loadModule('src/components/notes/useNoteActions.ts') as {
        useNoteActions: (onNeedCredits: () => void) => {
          playOrRedownload: (note: EpisodeNote, mode: 'play' | 'download', startSec?: number) => Promise<void>;
          playClip: (note: EpisodeNote, clip: { title: string; startSec: number; endSec: number }) => Promise<void>;
        };
      };
      const actions = useNoteActions(() => {});
      const privateFeed = 'https://www.patreon.com/rss/creator?auth=SUB_SECRET';
      const privateMedia = 'https://cdn.example.com/private.mp3?token=MEDIA_SECRET';
      const note = makeSampleNote({
        podcastId: 'pod-priv',
        podcastTitle: 'Private Show',
        feedUrl: privateFeed,
        mediaUrl: privateMedia,
        durationSec: 600,
      });

      // 1. Subscribed show, aged-off episode: normal play & playClip both surface refusal Alert
      h.pineStoreState.podcasts = [{ id: 'pod-priv', title: 'Private Show', feedUrl: privateFeed, settings: {} }];
      h.pineStoreState.episodes = [];
      await actions.playOrRedownload(note, 'play');
      assert.equal(h.alerts.length, 1);
      assert.match(h.alerts[0].message ?? '', /private/i);
      assert.match(h.alerts[0].message ?? '', /Archive|Spruce/i);

      await actions.playClip(note, { title: 'Quote', startSec: 5, endSec: 25 });
      assert.equal(h.alerts.length, 2);
      assert.match(h.alerts[1].message ?? '', /private/i);

      // 2. Unsubscribed private show: needs_resubscribe prompt -> tap confirm -> retry surfaces refusal Alert
      h.alerts.length = 0;
      h.pineStoreState.podcasts = [];
      await actions.playOrRedownload(note, 'download');
      assert.equal(h.alerts.length, 1);
      assert.ok(!/stream the original audio url directly/i.test(h.alerts[0].message ?? ''));
      const confirmDl = h.alerts[0].buttons?.find((b) => b.style !== 'cancel');
      assert.ok(confirmDl?.onPress, 'resubscribe confirm button must exist');
      await confirmDl!.onPress!();
      assert.equal(h.alerts.length, 2, 'allowResubscribe retry refusal must surface an Alert');
      assert.match(h.alerts[1].message ?? '', /private/i);
      assert.match(h.alerts[1].message ?? '', /Archive|Spruce/i);

      // 3. Unsubscribed private show via playClip: needs_resubscribe -> confirm -> refusal Alert
      h.alerts.length = 0;
      await actions.playClip(note, { title: 'Quote', startSec: 5, endSec: 25 });
      assert.equal(h.alerts.length, 1);
      assert.ok(!/stream the original audio url directly/i.test(h.alerts[0].message ?? ''));
      const confirmClip = h.alerts[0].buttons?.find((b) => b.style !== 'cancel');
      assert.ok(confirmClip?.onPress);
      await confirmClip!.onPress!();
      assert.equal(h.alerts.length, 2, 'playClip allowResubscribe retry refusal must surface an Alert');
      assert.match(h.alerts[1].message ?? '', /private/i);

      assert.deepEqual(h.openedUrls, [], 'no caller path may open a private link externally');

      // 4. Verify src/app/note/[id].tsx handles private_link_refused in both normal and retry paths
      const noteScreenSrc = fs.readFileSync(
        path.resolve(__dirname, '../../../src/app/note/[id].tsx'),
        'utf8'
      );
      const handlerStart = noteScreenSrc.indexOf('const handlePlayOrRedownload = useCallback(');
      assert.ok(handlerStart !== -1);
      const handlerSrc = noteScreenSrc.slice(handlerStart, handlerStart + 3200);
      assert.ok(handlerSrc.includes("res.action === 'private_link_refused'"), 'note/[id].tsx must surface refusal on normal path');
      assert.ok(handlerSrc.includes("retry.action === 'private_link_refused'"), 'note/[id].tsx must surface refusal on retry path');
      assert.ok(!handlerSrc.includes('Linking.openURL'), 'note/[id].tsx handlePlayOrRedownload must never call Linking.openURL');
    } finally {
      h.cleanup();
    }
  });
});

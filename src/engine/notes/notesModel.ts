/**
 * Pine Notes — Pure Domain Model, Canonical Episode Hashing, Markdown Exporter,
 * Temporal & BM25 On-Device Search, 2-Stage Privacy-Preserving LLM Hybrid Search,
 * Pay-As-You-Go Top-Up Credits, and Backfill Estimator.
 *
 * ZERO React Native / Expo native imports so this module compiles & tests cleanly
 * in both Expo (`tsc --noEmit`) and Node (`node --test`).
 *
 * Privacy Invariants:
 *  - ZERO user accounts, emails, device IDs, IP logs, or server-side listening histories.
 *  - Authentication uses ONLY an anonymous high-entropy bearer credit key (`pine_...`).
 *  - Private / password-protected / query-token RSS feeds & imported local files are
 *    NEVER auto-sent to the server.
 *  - Stage-1 search runs 100% on-device (offline & forever after $0 balance).
 *  - Stage-2 LLM search sends ONLY `{ query, nowIso }` to `/search-expand` and ONLY
 *    the top matching candidate excerpts (<=12, <=1200 chars each) to `/search-rerank`.
 */

import { classifyFeedPrivacy } from '../discovery/feedPrivacy';
import { DaiAnchors, parseDaiAnchors } from '../playback/daiAnchors';
import {
  DaiAdLibraryDescriptor,
  DaiTrackDescriptor,
  parseDaiAdLibraryDescriptor,
  parseDaiTrackDescriptor,
} from '../playback/daiTrackDescriptors';
import { canonicalizeUrlWithoutQuery } from '../utils/canonicalUrl';
import { formatTopupLimitUsd } from './topupAmount';
import { foldCharacters } from '../search/localSearch';

export const DEFAULT_NOTES_API_URL = 'https://spruceapp.fm/api/notes';
export const NOTES_CREDIT_KEY_STORAGE_KEY = 'pine_notes_credit_key_v1';
export const NOTES_WALLET_META_KEY = 'pine_notes_wallet_meta_v1';
export const NOTES_PREFS_KEY = 'pine_notes_prefs_v1';

export const MICROS_PER_USD = 1_000_000;
export const DEFAULT_MARGIN_PCT = 50;
export const TOPUP_PACK_AMOUNTS_USD = [2, 5, 10, 25] as const;
export const MIN_TOPUP_USD = 1;
export const MAX_TOPUP_USD = 100;

export const NOTES_TOPUP_POLL_INTERVAL_MS = 3_000;
export const NOTES_JOB_POLL_INTERVAL_MS = 3_000;
export const NOTES_JOB_POLL_BACKOFF_MS = [3_000, 5_000, 10_000, 20_000, 30_000] as const;

/**
 * Adaptive backoff schedule for pending Notes transcription job polling:
 * starts at 3s on new job / state progress, then backs off to 5s -> 10s -> 20s -> 30s
 * on consecutive unchanged or errored polls.
 */
export function nextNotesJobPollDelayMs(consecutiveNoProgressPolls: number): number {
  const idx = Math.max(
    0,
    Math.min(
      NOTES_JOB_POLL_BACKOFF_MS.length - 1,
      Math.floor(Number.isFinite(consecutiveNoProgressPolls) ? consecutiveNoProgressPolls : 0)
    )
  );
  return NOTES_JOB_POLL_BACKOFF_MS[idx];
}
export const NOTES_FETCH_TIMEOUT_MS = 20_000;
// Per-endpoint deadlines sit above the server's worst case. The server keeps the fee for
// work it finishes, so a client that gives up first pays for an answer it never sees.
/** Search: two language-model providers at 20 s each on failover, plus network margin. */
export const NOTES_SEARCH_TIMEOUT_MS = 45_000;
/** Clip: 120 s audio download plus 120 s ffmpeg trim, plus network margin. */
export const NOTES_CLIP_TIMEOUT_MS = 255_000;
/** Archive store: up to 300 s audio download plus the bucket upload, inside one request. */
export const NOTES_ARCHIVE_STORE_TIMEOUT_MS = 360_000;
export const MAX_RERANK_CANDIDATES = 12;
export const MAX_RERANK_EXCERPT_CHARS = 1_200;
export const MAX_RERANK_SLICES_PER_CANDIDATE = 8;
export const MAX_RERANK_SLICE_CHARS = 400;
export const MAX_AUDIO_CLIP_DURATION_SEC = 180;
export const AUDIO_FP_SLICE_BYTES = 65_536;
export const AUDIO_FP_FULL_THRESHOLD = 196_608; // 3 * 65_536

// ---------------------------------------------------------------------------
// Core Types
// ---------------------------------------------------------------------------

export type NoteStatus =
  | 'pending_backfill'
  | 'queued'
  | 'processing'
  | 'ready'
  | 'failed';

export interface NoteHighlight {
  timeSec: number;
  text: string;
}

export interface NoteLink {
  label: string;
  url: string;
}

export interface NoteQuote {
  text: string;
  speaker?: string;
  timeSec?: number;
}

export interface NoteTranscriptSegment {
  startSec: number;
  endSec: number;
  speaker?: string;
  text: string;
}

export interface NoteAdSegment {
  startSec: number;
  endSec: number;
  sponsor?: string;
  confidence?: number;
  source?: 'ai' | 'chapter' | 'transcript';
}

export interface BookmarkLike {
  id: string;
  episodeId?: string;
  positionMs: number;
  label?: string;
  note?: string;
  createdAt: number;
}

export interface CorrelatedBookmark {
  bookmark: BookmarkLike;
  positionSec: number;
  displayLabel: string;
  /** Index into `note.transcript` of the exact or closest matching segment. */
  matchedSegmentIndex: number | null;
  matchedSegment: NoteTranscriptSegment | null;
  /** Surrounding transcript quote within ±contextWindowSec (default ±18s). */
  contextQuote: string;
  contextStartSec: number | null;
  /** Nearest note highlight within ±highlightWindowSec (default ±45s), if any. */
  nearestHighlight: NoteHighlight | null;
  nearestHighlightDeltaSec: number | null;
}

/** Alias exported for interoperability with consumers expecting `EpisodeNoteRecord`. */
export type EpisodeNoteRecord = EpisodeNote;

export interface EpisodeNote {
  /** Canonical 64-char hex SHA-256 `episodeKey` (globally unique & stable across resubscribes). */
  id: string;
  episodeKey: string;
  /** Local Pine `Episode.id` if currently present in library. */
  episodeId?: string;
  podcastId?: string;
  podcastTitle: string;
  episodeTitle: string;
  artworkUrl?: string;
  feedUrl: string;
  episodeGuid: string;
  mediaUrl: string;
  transcriptUrl?: string;
  /** Unix epoch ms (0 if unknown). */
  publishedAt: number;
  /** Unix epoch ms when user listened / captured the episode. */
  listenedAt: number;
  durationSec: number;

  status: NoteStatus;
  jobId?: string;
  provider?: string;
  etaSeconds?: number;
  errorMessage?: string;

  summary: string;
  highlights: NoteHighlight[];
  booksAndTools: string[];
  peopleAndOrgs: string[];
  links: NoteLink[];
  figuresAndQuotes: NoteQuote[];
  tags: string[];
  transcript: NoteTranscriptSegment[];
  adSegments?: NoteAdSegment[];
  possibleAdSegments?: NoteAdSegment[];
  /**
   * The length the server measured on the cut its ad times and transcript came from. Smart Skip
   * auto-skips this note's ads only on a file of this length; never the feed's `durationSec`.
   */
  measuredDurationSec?: number;
  /** Optional 64-char hex O(1) audio fingerprint hash for exact DAI ad-timestamp matching. */
  audioHash?: string;
  notesMarkdown: string;
  localMdFilename?: string;
  /**
   * The show is subscribed with a username or password, so its URLs look public but
   * are not. Not stored: the notes service sets it from the library before exporting.
   */
  authenticatedFeed?: boolean;
  /**
   * The feed was private when the note was made: a saved login, imported media, or a private
   * address. Kept so a Retry never sends the feed after its show leaves the library. Stored on
   * this device only and never exported. Unset on notes made before it was recorded.
   */
  isPrivateFeed?: boolean;
  /**
   * The private source hash (`computePrivateSourceHash`) recorded at the note's first private
   * capture, and sent with it from then on: a Retry after its show's login was edited or the
   * show left the library still reaches the same server job. Stored on this device only and
   * never exported. Unset on public notes and on notes made before it was recorded.
   */
  privateSourceHash?: string;

  costMicros?: number;
  cachedHit?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface NotesPricingInfo {
  /** Optional: older servers may report these; they are never shown to users. */
  marginPct?: number;
  marginMultiplier?: number;
  /** Estimated USD per 1 hour of fresh notes + transcript generation. */
  estPerHourAudioUsd: number;
  /** Estimated USD per 1 hour when Podcasting 2.0 `<podcast:transcript>` skips STT. */
  estPerHourWithTranscriptUsd: number;
  /** Estimated USD per 1 hour when an episode is already prepared (half fresh price). */
  cacheHitUsd: number;
  /** Estimated USD per 2-stage AI semantic search query (default ~$0.002982). */
  searchUsd: number;
  /** Podcast archive storage price in micros per GB per month (default 120,000 = $0.12). */
  archiveMicrosPerGbMonth: number;
  archiveUsdPerGbMonth: number;
  /** Days an archived episode is kept after credits reach $0 before deletion. */
  archiveGraceDays: number;
  topupPacksUsd: number[];
  minTopupUsd: number;
  maxTopupUsd: number;
}

export const DEFAULT_ARCHIVE_MICROS_PER_GB_MONTH = 120_000;
export const DEFAULT_ARCHIVE_USD_PER_GB_MONTH = 0.12;
export const DEFAULT_ARCHIVE_SHARED_MICROS_PER_GB_MONTH = 60_000;
export const DEFAULT_ARCHIVE_SHARED_USD_PER_GB_MONTH = 0.06;
export const DEFAULT_ARCHIVE_GRACE_DAYS = 7;

/**
 * The fallback price schedule `DEFAULT_NOTES_PRICING` belongs to. A price list stored against an
 * older schedule (1.0.0-1.0.2 saved one without a version) is dropped on load, so a stale cached
 * copy never outranks the current fallback before the server answers. Bump it with the defaults.
 */
export const NOTES_PRICING_VERSION = 3;

export const DEFAULT_NOTES_PRICING: NotesPricingInfo = {
  estPerHourAudioUsd: 0.091758,
  estPerHourWithTranscriptUsd: 0.041358,
  cacheHitUsd: 0.045879,
  searchUsd: 0.002982,
  archiveMicrosPerGbMonth: DEFAULT_ARCHIVE_MICROS_PER_GB_MONTH,
  archiveUsdPerGbMonth: DEFAULT_ARCHIVE_USD_PER_GB_MONTH,
  archiveGraceDays: DEFAULT_ARCHIVE_GRACE_DAYS,
  topupPacksUsd: [...TOPUP_PACK_AMOUNTS_USD],
  minTopupUsd: MIN_TOPUP_USD,
  maxTopupUsd: MAX_TOPUP_USD,
};

export interface NotesWalletState {
  /** Anonymous high-entropy bearer credit key, never tied to any account/email. */
  creditKey: string | null;
  balanceMicros: number;
  balanceUsd: number;
  pricing: NotesPricingInfo;
  lastSyncedAt: number | null;
}

export const EMPTY_NOTES_WALLET: NotesWalletState = {
  creditKey: null,
  balanceMicros: 0,
  balanceUsd: 0,
  pricing: { ...DEFAULT_NOTES_PRICING },
  lastSyncedAt: null,
};

export interface PersonalNote {
  episodeKey: string;
  markdown: string;
  podcastTitle: string;
  episodeTitle: string;
  feedUrl?: string;
  artworkUrl?: string;
  /** Unix epoch ms (0 if unknown). */
  publishedAt: number;
  episodeId?: string;
  podcastId?: string;
  /** True when created for a private or credentialed feed; stays private even after unsubscribe. */
  isPrivateFeed?: boolean;
  createdAt: number;
  updatedAt: number;
}

export type NotesLibraryView = 'folders' | 'tree';
export type NotesEditorMode = 'rich' | 'markdown';

export interface NotesPreferences {
  /** Paid notes for every episode listened to. Opt-in: off for new installs. */
  autoCaptureListened: boolean;
  aiSearchEnabled: boolean;
  skipPrivateFeeds: boolean;
  /** Canonicalized feed URLs of podcasts the user never wants transcribed. */
  excludedFeedUrls: string[];
  /** The listener has seen and accepted the cost of a manual "Capture notes" once. */
  manualCaptureCostConfirmed: boolean;
  /** Notes tab presentation: artwork folder grid (default) or expandable tree. */
  libraryView: NotesLibraryView;
  /** Default My Notes editor mode: rich text (default) or plain Markdown. */
  editorMode: NotesEditorMode;
}

export const DEFAULT_NOTES_PREFERENCES: NotesPreferences = {
  autoCaptureListened: false,
  aiSearchEnabled: true,
  skipPrivateFeeds: false,
  excludedFeedUrls: [],
  manualCaptureCostConfirmed: false,
  libraryView: 'folders',
  editorMode: 'rich',
};

/**
 * True when this app container is an older install that used credits: it holds a credit
 * key and notes made with it. A key alone does not count: on iOS it lives in the keychain,
 * which outlives an uninstall, so a fresh reinstall can find one with no other data.
 */
export function isOlderPaidInstall(params: {
  hasCreditKey: boolean;
  storedNoteCount: number;
}): boolean {
  return params.hasCreditKey && params.storedNoteCount > 0;
}

/**
 * Preferences as stored, with defaults for missing keys. Automatic notes became opt-in;
 * an older paid install (`isOlderPaidInstall`) that never stored the setting has been
 * getting automatic notes (the old default), so it keeps them. A stored value always wins.
 */
export function resolveStoredNotesPreferences(
  stored: Partial<NotesPreferences> | null,
  olderPaidInstall: boolean
): NotesPreferences {
  const autoCaptureListened =
    typeof stored?.autoCaptureListened === 'boolean'
      ? stored.autoCaptureListened
      : olderPaidInstall;
  const libraryView: NotesLibraryView =
    stored?.libraryView === 'folders' || stored?.libraryView === 'tree'
      ? stored.libraryView
      : 'folders';
  const editorMode: NotesEditorMode =
    stored?.editorMode === 'rich' || stored?.editorMode === 'markdown'
      ? stored.editorMode
      : 'rich';
  return {
    ...DEFAULT_NOTES_PREFERENCES,
    ...stored,
    autoCaptureListened,
    libraryView,
    editorMode,
    excludedFeedUrls: normalizeExcludedFeedUrls(stored?.excludedFeedUrls),
  };
}

export type ManualCaptureStep = 'capture' | 'confirm_cost';

/**
 * A manual "Capture notes" shows its cost once. Without credits it goes straight to the
 * capture, which ends at Add credits, so there is no cost to confirm yet.
 */
export function manualCaptureStep(params: {
  hasCredits: boolean;
  costConfirmed: boolean;
}): ManualCaptureStep {
  return params.hasCredits && !params.costConfirmed ? 'confirm_cost' : 'capture';
}

export interface NotesHealthInfo {
  ok: boolean;
  configured: boolean;
  btcpayConfigured: boolean;
  btcpayUrl: string | null;
  sttProviders: string[];
  llmProviders: string[];
  pricing: NotesPricingInfo;
}

export type TopupInvoiceStatus =
  | 'New'
  | 'Processing'
  | 'Settled'
  | 'Expired'
  | 'Invalid';

export interface TopupInvoice {
  invoiceId: string;
  bolt11: string;
  amountSats: number;
  amountUsd: number;
  expiresAt: string;
  expiresAtMs: number;
  checkoutLink: string | null;
  /** If server auto-provisioned a fresh anonymous wallet key alongside the first top-up. */
  creditKey?: string;
}

export interface TopupStatusResult {
  status: TopupInvoiceStatus;
  settled: boolean;
  credited: boolean;
  amountUsd?: number;
  amountSats?: number;
  creditedMicros?: number;
  balanceMicros?: number;
  balanceUsd?: number;
  creditKey?: string;
  error?: string;
}

export interface BackfillEpisodeInput {
  /** The key the episode's capture sends (`queueNoteKeys`): a private feed's is its private key. */
  episodeKey: string;
  durationSec: number;
  hasTranscriptUrl?: boolean;
}

export interface BackfillPerEpisodeEstimate {
  episodeKey: string;
  cached: boolean;
  estimatedMicros: number;
}

export interface BackfillEstimateResult {
  totalEstimatedMicros: number;
  totalEstimatedUsd: number;
  cachedCount: number;
  freshCount: number;
  source: 'server' | 'local_estimate';
  perEpisode: BackfillPerEpisodeEstimate[];
  /** Set when the server quote failed and this is the on-device fallback estimate. */
  fallbackError?: string;
}

export interface QueueNoteRequestPayload {
  episodeKey: string;
  /** Optional 64-char hex fast audio fingerprint hash for DAI-accurate ad timestamp indexing. */
  audioHash?: string;
  mediaUrl: string;
  feedUrl?: string;
  guid?: string;
  /** A private feed's source hash (`computePrivateSourceHash`), sent in place of its feed. */
  sourceHash?: string;
  /** A private feed's guid hash (`computeEpisodeIdHash`), sent in place of its guid. */
  episodeIdHash?: string;
  podcastTitle: string;
  episodeTitle: string;
  publishedAt?: string | number;
  durationSec?: number;
  transcriptUrl?: string;
}

export interface AdTimestampsLookupResult {
  hit: boolean;
  matchType?: 'audioHash' | 'episodeKey';
  adSegments: NoteAdSegment[];
  possibleAdSegments?: NoteAdSegment[];
  /** The length the server measured on the cut these times came from; absent when unmeasured. */
  durationSec?: number;
  updatedAt?: number;
  /** These are the free ad job's first minutes only, never kept on the device. */
  partial?: boolean;
  /** The free ad job for this episode runs now (`status: 'pending'`), with or without a partial. */
  pending?: boolean;
  /** The server runs no ad job for this episode now (`status: 'unavailable'`), so polling stops. */
  unavailable?: boolean;
  unavailableReason?: AdTimesUnavailableReason;
  /** The server's wait: before the next poll while pending, before the next ask when unavailable. */
  retryAfterSec?: number;
  /**
   * The anchors of the server's cut (ADR-049), asked for with `includeAnchors`: only with an
   * episode's final, never with a partial or an exact (audio-hash) match.
   */
  daiAnchors?: DaiAnchors;
  /**
   * Full-track fingerprint descriptor (Revision 2 / ADR-051), asked for with `includeTrack`:
   * only with an episode's final, never with a partial or an exact (audio-hash) match.
   */
  daiTrack?: DaiTrackDescriptor;
  /**
   * Exact server ad spans (un-merged, preserving any 1–2 s gaps) carried with `daiTrack` so
   * `canonicalTimelineDigest` verification and full-track alignment match the server's timeline
   * verbatim instead of `normalizeAdSegments`'s 2 s display merge.
   */
  rawServerAdSegments?: NoteAdSegment[];
  rawServerPossibleAdSegments?: NoteAdSegment[];
  /**
   * Tier B confirmed-ad library bucket descriptor, asked for with `includeAdLibrary`:
   * only with an episode's final, never with a partial or an exact (audio-hash) match.
   */
  adLibrary?: DaiAdLibraryDescriptor;
}

/**
 * `POST /ad-timestamps/request` body: a public episode's identity only. No audio link and no
 * length: either can carry the listener's own cut; the server reads the enclosure from the feed.
 */
export interface AdTimesRequestPayload {
  episodeKey: string;
  feedUrl: string;
  guid: string;
}

/** Why the server runs no ad job now; `unknown` is any reason this build does not know. */
export type AdTimesUnavailableReason = 'capped' | 'failed' | 'too_long' | 'unverified' | 'unknown';

/** The ad times a ready or pending answer carries, bounded by the server's own length. */
export interface AdTimesFound {
  adSegments: NoteAdSegment[];
  possibleAdSegments: NoteAdSegment[];
  durationSec?: number;
}

/** What `/ad-timestamps/request` answered. Errors (400, 429, offline) throw `NotesApiError`. */
export type AdTimesRequestAnswer =
  | ({ status: 'ready' } & AdTimesFound)
  | ({ status: 'pending'; partial: boolean; retryAfterSec?: number } & AdTimesFound)
  | { status: 'unavailable'; reason: AdTimesUnavailableReason; retryAfterSec?: number };

export interface ServerNoteContent {
  episodeKey: string;
  podcastTitle?: string;
  episodeTitle?: string;
  publishedAt?: number;
  durationSec?: number;
  /** The length the server measured on its cut; absent when it could not measure one. */
  measuredDurationSec?: number;
  summary: string;
  highlights: NoteHighlight[];
  booksAndTools: string[];
  peopleAndOrgs: string[];
  links: NoteLink[];
  figuresAndQuotes: NoteQuote[];
  tags: string[];
  transcript: NoteTranscriptSegment[];
  adSegments?: NoteAdSegment[];
  possibleAdSegments?: NoteAdSegment[];
  notesMarkdown: string;
  provider?: string;
  createdAt?: number;
  costMicros?: number;
  balanceMicros?: number;
  balanceUsd?: number;
  cachedHit?: boolean;
}

export type LookupNoteResponse =
  | {
      status: 'ready';
      note: ServerNoteContent;
      costMicros?: number;
      balanceMicros?: number;
      balanceUsd?: number;
    }
  | {
      status: 'queued' | 'processing';
      jobId: string;
      episodeKey: string;
      provider?: string;
      etaSeconds?: number;
    }
  | {
      status: 'miss';
      episodeKey: string;
    };

export type QueueNoteResponse =
  | {
      status: 'ready';
      note: ServerNoteContent;
      costMicros?: number;
      balanceMicros?: number;
      balanceUsd?: number;
    }
  | {
      status: 'queued' | 'processing';
      jobId: string;
      episodeKey: string;
      provider?: string;
      etaSeconds?: number;
      estimatedCostMicros?: number;
    };

export interface PollNoteJobResponse {
  jobId: string;
  episodeKey: string;
  status: 'queued' | 'processing' | 'ready' | 'failed';
  provider?: string;
  etaSeconds?: number;
  note?: ServerNoteContent;
  costMicros?: number;
  balanceMicros?: number;
  balanceUsd?: number;
  error?: string;
}

export interface SearchDateRange {
  startMs?: number;
  endMs?: number;
  startIso?: string;
  endIso?: string;
  label?: string;
}

export interface ParsedTemporalQuery {
  originalQuery: string;
  cleanedQuery: string;
  dateRange?: SearchDateRange;
}

export interface NoteTranscriptSlice {
  startSec: number;
  endSec: number;
  text: string;
}

export interface NoteAudioClip {
  startSec: number;
  endSec: number;
  title: string;
  quote: string;
}

export interface ParsedNaturalSearchIntent {
  originalQuery: string;
  cleanedQuery: string;
  dateRange?: SearchDateRange;
  guestFilters: string[];
  topicFilters: string[];
  wantsTopics: boolean;
  wantsClips: boolean;
}

export interface SearchExpandResult {
  keywords: string[];
  synonyms: string[];
  entities: string[];
  guestFilters?: string[];
  topicFilters?: string[];
  wantsTopics?: boolean;
  wantsClips?: boolean;
  dateRange?: SearchDateRange;
  intentSummary?: string;
  provider?: string;
  costMicros?: number;
  balanceMicros?: number;
  balanceUsd?: number;
}

export interface SearchRerankCandidate {
  episodeKey: string;
  podcastTitle: string;
  episodeTitle: string;
  publishedAt: string;
  durationSec?: number;
  excerpt: string;
  summary?: string;
  highlights?: NoteHighlight[];
  transcriptSlices?: NoteTranscriptSlice[];
}

export interface SearchRerankItem {
  episodeKey: string;
  relevanceScore: number;
  matchReason: string;
  topicsCovered?: string[];
  bestTimestampSec?: number;
  matchedQuote?: string;
  clips?: NoteAudioClip[];
}

export interface SearchRerankResponse {
  answer: string;
  allTopicsCovered?: string[];
  ranked: SearchRerankItem[];
  provider?: string;
  costMicros?: number;
  balanceMicros?: number;
  balanceUsd?: number;
}

export interface NoteSearchHit {
  note: EpisodeNote;
  score: number;
  matchReason: string;
  matchedQuote?: string;
  bestTimestampSec?: number;
  matchedDateRange?: boolean;
  quoteFromBookmark?: boolean;
  topicsCovered?: string[];
  clips?: NoteAudioClip[];
  source: 'local' | 'ai_rerank';
}

export interface HybridSearchResult {
  query: string;
  mode: 'local' | 'ai_enhanced' | 'ai_expanded_local';
  aiAnswer?: string;
  allTopicsCovered?: string[];
  wantsClips?: boolean;
  wantsTopics?: boolean;
  dateRangeLabel?: string;
  hits: NoteSearchHit[];
  degradedReason?: string;
  updatedBalanceMicros?: number;
  updatedBalanceUsd?: number;
  totalCostMicros?: number;
}

export type NotesApiErrorCode =
  | 'INSUFFICIENT_CREDITS'
  | 'NOT_CONFIGURED'
  | 'UNAUTHORIZED'
  | 'RATE_LIMITED'
  | 'NETWORK'
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'SERVER_ERROR';

export class NotesApiError extends Error {
  readonly code: NotesApiErrorCode;
  readonly statusCode?: number;
  readonly retryAfterSec?: number;
  readonly balanceMicros?: number;
  readonly requiredMicros?: number;
  /** The server's own `error` code (`TOPUP_REFUNDED`): for rules only, never shown to people. */
  readonly serverCode?: string;

  constructor(
    code: NotesApiErrorCode,
    message: string,
    opts?: {
      statusCode?: number;
      retryAfterSec?: number;
      balanceMicros?: number;
      requiredMicros?: number;
      serverCode?: string;
    }
  ) {
    super(message);
    this.name = 'NotesApiError';
    this.code = code;
    this.statusCode = opts?.statusCode;
    this.retryAfterSec = opts?.retryAfterSec;
    this.balanceMicros = opts?.balanceMicros;
    this.requiredMicros = opts?.requiredMicros;
    this.serverCode = opts?.serverCode;
  }
}

/** The `409` a top-up answers once Apple refunded it (`/topup/iap`, the Lightning status route). */
const TOPUP_REFUNDED_CODE = 'TOPUP_REFUNDED';
const CONFLICT_STATUS = 409;

/** The top-up was refunded: it never credits any wallet, so it is not asked about again. */
export function isRefundedTopupError(err: unknown): boolean {
  return (
    err instanceof NotesApiError &&
    err.statusCode === CONFLICT_STATUS &&
    err.serverCode === TOPUP_REFUNDED_CODE
  );
}

/**
 * The server did not run the request: storage or the app was briefly unavailable (503)
 * or the proxy could not reach it (502). A 504 is left out because the work may have run.
 */
const RETRYABLE_HTTP_STATUSES: ReadonlySet<number> = new Set([502, 503]);

/**
 * True when the same request may succeed later without user action: offline, rate
 * limited, or the server was briefly unavailable.
 */
export function isRetryableNotesError(err: unknown): boolean {
  if (!(err instanceof NotesApiError)) return false;
  if (err.code === 'NETWORK' || err.code === 'RATE_LIMITED') return true;
  return (
    err.code === 'SERVER_ERROR' &&
    err.statusCode !== undefined &&
    RETRYABLE_HTTP_STATUSES.has(err.statusCode)
  );
}

export type NotesFetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  }
) => Promise<{
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  text(): Promise<string>;
}>;

// ---------------------------------------------------------------------------
// Pure-JS SHA-256 (FIPS 180-4 / RFC 6234) — Zero native or Node crypto imports
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
  0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
  0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
  0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
  0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
  0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
  0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

function utf8Encode(str: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < str.length; i++) {
    let cp = str.charCodeAt(i);
    if (cp < 0x80) {
      bytes.push(cp);
    } else if (cp < 0x800) {
      bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
        cp = 0x10000 + (((cp & 0x3ff) << 10) | (next & 0x3ff));
        bytes.push(
          0xf0 | (cp >> 18),
          0x80 | ((cp >> 12) & 0x3f),
          0x80 | ((cp >> 6) & 0x3f),
          0x80 | (cp & 0x3f)
        );
      } else {
        bytes.push(0xef, 0xbf, 0xbd);
      }
    } else if (cp >= 0xd800 && cp <= 0xdfff) {
      bytes.push(0xef, 0xbf, 0xbd);
    } else {
      bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    }
  }
  return new Uint8Array(bytes);
}

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

/**
 * Pure-JS RFC 6234 SHA-256 over arbitrary bytes returning a 64-character lowercase hex digest.
 */
export function sha256BytesHex(msg: Uint8Array): string {
  const bitLen = msg.length * 8;
  const paddedLen = Math.ceil((msg.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(msg);
  padded[msg.length] = 0x80;

  const view = new DataView(padded.buffer);
  const hiBits = Math.floor(bitLen / 0x100000000);
  const loBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, hiBits, false);
  view.setUint32(paddedLen - 4, loBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, '0'))
    .join('');
}

/**
 * Pure-JS RFC 6234 SHA-256 returning a 64-character lowercase hex digest.
 */
export function sha256Hex(input: string): string {
  return sha256BytesHex(utf8Encode(input));
}

// ---------------------------------------------------------------------------
// Canonical Episode Key & Privacy Guards
// ---------------------------------------------------------------------------

export { canonicalizeUrlWithoutQuery };

/**
 * What a private feed's episode sends in place of its guid, which never leaves the device:
 * `sha256("pine-guid-v1|<guid>")`. Same contract as the server's `computeEpisodeIdHash`.
 */
export function computeEpisodeIdHash(guid: string): string {
  return sha256Hex(`pine-guid-v1|${guid.trim()}`);
}

/**
 * Computes the canonical 64-char hex SHA-256 `episodeKey` shared across all Pine
 * users for instant global deduplication without exposing any private tokens:
 *  1. Preferred: `feedUrl` + `guid` -> `sha256("pine-ep-v1|feed:<canonFeed>|guid:<guid>")`
 *  2. Fallback: `mediaUrl` -> `sha256("pine-ep-v1|media:<canonMedia>")`
 * A private feed's episode has its own key, which no other listener can work out
 * (`computePrivateEpisodeKey`, `pine-ep-v2`).
 */
export function computeEpisodeKey(input: { feedUrl?: string; guid?: string; mediaUrl?: string }): string {
  const feed = (input.feedUrl ?? '').trim();
  const guid = (input.guid ?? '').trim();
  const media = (input.mediaUrl ?? '').trim();

  if (feed && guid) {
    const canonFeed = canonicalizeUrlWithoutQuery(feed, true);
    return sha256Hex(`pine-ep-v1|feed:${canonFeed}|guid:${guid}`);
  }
  if (media) {
    return sha256Hex(`pine-ep-v1|media:${canonicalizeUrlWithoutQuery(media, true)}`);
  }
  return sha256Hex(`pine-ep-v1|fallback:${feed}|${guid}`);
}

const WEB_SCHEME_PREFIX = /^https?:\/\//i;
// Where an address's authority (userinfo, host, port) ends: at its path or its query.
const AUTHORITY_END = /[/?]/;

/**
 * A private source address as its hash reads it. A feed token lives in the userinfo, the
 * path or the query, so those stay exactly as given; only what changes while the
 * subscription does not is dropped: surrounding spaces, the fragment, the scheme (a feed
 * moving between http and https) and the host's case.
 */
function privateSourceIdentity(sourceUrl: string): string {
  const address = sourceUrl.trim().split('#')[0].replace(WEB_SCHEME_PREFIX, '');
  const authorityEnd = address.search(AUTHORITY_END);
  const authority = authorityEnd === -1 ? address : address.slice(0, authorityEnd);
  const rest = authorityEnd === -1 ? '' : address.slice(authorityEnd);
  const hostStart = authority.lastIndexOf('@') + 1;
  return authority.slice(0, hostStart) + authority.slice(hostStart).toLowerCase() + rest;
}

/**
 * What a private episode sends for where it comes from, which never leaves the device:
 * `sha256("pine-src-v1|<source address>")`. Only someone holding the address can work it out.
 */
export function computePrivateSourceHash(sourceUrl: string): string {
  return sha256Hex(`pine-src-v1|${privateSourceIdentity(sourceUrl)}`);
}

const DEFAULT_PORT_BY_SCHEME: Readonly<Record<string, string>> = { 'http://': ':80', 'https://': ':443' };
const TRAILING_SLASHES = /\/+$/;

/**
 * A feed address as one subscription, or '' for none. Dropped is only what spells the same
 * address another way, as every other matcher reads it: the scheme (http and https are one),
 * the host's case, a default port, trailing slashes on the path (a slash-only feed move), the
 * fragment. The login, the path's case and the whole query stay as given: a token or a login
 * there makes another subscription. For comparing only: a recorded source hash keeps reading
 * the address as `privateSourceIdentity` does.
 */
export function feedSubscriptionIdentity(feedUrl: string | undefined): string {
  const address = feedUrl?.trim().split('#')[0] ?? '';
  if (!address) return '';
  const scheme = WEB_SCHEME_PREFIX.exec(address)?.[0].toLowerCase() ?? '';
  const rest = address.slice(scheme.length);
  const authorityEnd = rest.search(AUTHORITY_END);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  const pathAndQuery = authorityEnd === -1 ? '' : rest.slice(authorityEnd);
  return subscriptionAuthority(authority, DEFAULT_PORT_BY_SCHEME[scheme]) + subscriptionPath(pathAndQuery);
}

/** The login as given, and the host lowercased without its scheme's default port. */
function subscriptionAuthority(authority: string, defaultPort: string | undefined): string {
  const hostStart = authority.lastIndexOf('@') + 1;
  const host = authority.slice(hostStart).toLowerCase();
  const bareHost = defaultPort && host.endsWith(defaultPort) ? host.slice(0, -defaultPort.length) : host;
  return authority.slice(0, hostStart) + bareHost;
}

/** The path without trailing slashes, and the query as given. */
function subscriptionPath(pathAndQuery: string): string {
  const queryStart = pathAndQuery.indexOf('?');
  const path = queryStart === -1 ? pathAndQuery : pathAndQuery.slice(0, queryStart);
  const query = queryStart === -1 ? '' : pathAndQuery.slice(queryStart);
  return path.replace(TRAILING_SLASHES, '') + query;
}

/**
 * Whether two feed addresses are one subscription (`feedSubscriptionIdentity`): the same login,
 * path and query, however the address is spelled. A private feed at a public feed's address,
 * with a token added to its query or login, is another one.
 */
export function isSameFeedSubscription(feedUrl: string | undefined, otherFeedUrl: string | undefined): boolean {
  const identity = feedSubscriptionIdentity(feedUrl);
  return identity !== '' && identity === feedSubscriptionIdentity(otherFeedUrl);
}

const URL_SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:\/\//i;
// Where an address's authority ends while its fragment is still on it.
const AUTHORITY_OR_FRAGMENT_END = /[/?#]/;

/**
 * A feed address with the show's saved login name as its userinfo (`name@host`). A login
 * feed's address may be public, so without the name anyone could work out its source. The
 * name is lowercased, as the host is, so devices that saved "Dan" and "dan" share one source.
 * An address with its own userinfo already names its login and is kept as given.
 */
function withLoginName(feedUrl: string, username: string | undefined): string {
  const name = username?.trim().toLowerCase();
  if (!name) return feedUrl;
  const scheme = URL_SCHEME_PREFIX.exec(feedUrl)?.[0] ?? '';
  const address = feedUrl.slice(scheme.length);
  const authorityEnd = address.search(AUTHORITY_OR_FRAGMENT_END);
  const authority = authorityEnd === -1 ? address : address.slice(0, authorityEnd);
  return authority.includes('@') ? feedUrl : `${scheme}${encodeURIComponent(name)}@${address}`;
}

/**
 * The address a private episode's source hash is made from: its feed as the listener
 * subscribed to it, with the show's saved username (`withLoginName`), else (no feed) its full
 * audio link. The password is never part of it: it loads later, from secure storage, and a
 * key that changed once it loaded would archive the episode twice. Capture, Retry, backfill
 * and the Archive's matching all take it from here, so they agree on the key.
 */
export function privateSourceUrl(feedUrl: string | undefined, mediaUrl: string, username?: string): string {
  const feed = feedUrl?.trim();
  return feed ? withLoginName(feed, username) : mediaUrl;
}

/** A private feed's episode as the server may know it: two hashes, never its feed or guid. */
export interface PrivateEpisodeKey {
  episodeKey: string;
  /** The subscription's source (`computePrivateSourceHash`); always sent. */
  sourceHash: string;
  /** Sent in place of the guid; absent when the episode has no guid. */
  episodeIdHash?: string;
}

/** Where a private episode comes from: its source address, or the hash a note recorded of it. */
export type PrivateKeySource = { sourceUrl: string } | { sourceHash: string };

/**
 * The key of a private feed's episode (`pine-ep-v2`): its source hash, its audio address
 * and, when it has a guid, its guid hash (`src:<sourceHash>|media:<canonMedia>|gid:<hash>`).
 * The source is the subscriber's secret, so knowing the audio path and guid is not enough to
 * work out the key, and listeners with different feed addresses never share one.
 */
export function computePrivateEpisodeKey(
  input: { mediaUrl: string; guid?: string } & PrivateKeySource
): PrivateEpisodeKey {
  const sourceHash = 'sourceHash' in input ? input.sourceHash : computePrivateSourceHash(input.sourceUrl);
  const guid = (input.guid ?? '').trim();
  const episodeIdHash = guid ? computeEpisodeIdHash(guid) : undefined;
  const canonMedia = canonicalizeUrlWithoutQuery(input.mediaUrl, true);
  const guidPart = episodeIdHash ? `|gid:${episodeIdHash}` : '';
  const episodeKey = sha256Hex(`pine-ep-v2|src:${sourceHash}|media:${canonMedia}${guidPart}`);
  return episodeIdHash ? { episodeKey, sourceHash, episodeIdHash } : { episodeKey, sourceHash };
}

const EPISODE_KEY_RE = /^[a-f0-9]{64}$/;
export function isValidEpisodeKey(value: unknown): value is string {
  return typeof value === 'string' && EPISODE_KEY_RE.test(value);
}

export function isValidAudioHash(value: unknown): value is string {
  return typeof value === 'string' && EPISODE_KEY_RE.test(value);
}

/**
 * Shared fast O(1) audio fingerprint hash (byte-for-byte identical to `notes-server/cacheStore.mjs`):
 *   `sha256(concat("spruce-audio-fp-v1|" + fileSize + "|", head, mid, tail))`
 *   - If `fileSize <= 196_608`: pass full file bytes as `headBytes` (mid/tail empty).
 *   - Else: pass 65,536-byte slices from offset `0`, `floor((fileSize - 65536) / 2)`, and `fileSize - 65536`.
 */
export function computeAudioFingerprintHash(
  fileSize: number,
  headBytes: Uint8Array,
  midBytes?: Uint8Array,
  tailBytes?: Uint8Array
): string {
  const size = Math.trunc(Number(fileSize));
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error('fileSize must be a non-negative safe integer.');
  }
  const prefix = utf8Encode(`spruce-audio-fp-v1|${size}|`);
  const head = headBytes && headBytes.byteLength > 0 ? headBytes : new Uint8Array(0);
  const mid = midBytes && midBytes.byteLength > 0 ? midBytes : new Uint8Array(0);
  const tail = tailBytes && tailBytes.byteLength > 0 ? tailBytes : new Uint8Array(0);

  const combined = new Uint8Array(
    prefix.byteLength + head.byteLength + mid.byteLength + tail.byteLength
  );
  let offset = 0;
  combined.set(prefix, offset);
  offset += prefix.byteLength;
  if (head.byteLength > 0) {
    combined.set(head, offset);
    offset += head.byteLength;
  }
  if (mid.byteLength > 0) {
    combined.set(mid, offset);
    offset += mid.byteLength;
  }
  if (tail.byteLength > 0) {
    combined.set(tail, offset);
  }
  return sha256BytesHex(combined);
}

/**
 * Strict privacy guard: returns true if an episode belongs to a private,
 * authenticated, token-gated, or locally-imported feed that must NEVER be
 * auto-sent to an external transcription/notes server.
 */
export function isPrivateEpisodeForNotes(input: {
  feedUrl?: string;
  mediaUrl?: string;
  username?: string;
  hasPassword?: boolean;
  isImportedMedia?: boolean;
  /** A note keyed while its feed was listed keeps that key: its token path reads as listed (ADR-047). */
  tokenPathListed?: boolean;
}): boolean {
  if (input.isImportedMedia) return true;
  if (input.username?.trim() || input.hasPassword) return true;

  const feed = (input.feedUrl ?? '').trim();
  if (!feed) return true;
  if (feed.startsWith('local://') || feed.startsWith('file://') || feed.startsWith('content://')) {
    return true;
  }

  try {
    const parsedFeed = new URL(feed);
    if (parsedFeed.protocol !== 'https:' && parsedFeed.protocol !== 'http:') {
      return true;
    }
    if (parsedFeed.username || parsedFeed.password) return true;
    // Query parameters on RSS feeds commonly carry private Patreon/Memberful/Supercast auth tokens
    if (parsedFeed.search.length > 0) return true;
  } catch {
    return true;
  }
  // The shared rules also catch membership hosts, `/private/` paths and tokens in the path.
  const auth = { username: input.username, hasPassword: input.hasPassword };
  if (classifyFeedPrivacy(feed, auth, { tokenPathListed: input.tokenPathListed })) {
    return true;
  }

  const media = (input.mediaUrl ?? '').trim();
  if (media) {
    if (media.startsWith('file://') || media.startsWith('content://')) {
      return true;
    }
    try {
      const parsedMedia = new URL(media);
      if (parsedMedia.protocol !== 'https:' && parsedMedia.protocol !== 'http:') {
        return true;
      }
      if (parsedMedia.username || parsedMedia.password) return true;
      // Detect explicit private token query params on enclosure URLs
      const lowerSearch = parsedMedia.search.toLowerCase();
      if (
        /(?:^|[?&])(token|auth|secret|key|pass|password|apikey|api_key|sig|signature|access_token)=/.test(
          lowerSearch
        )
      ) {
        return true;
      }
    } catch {
      return true;
    }
  }

  return false;
}

/**
 * True when a note's feed or audio URL may carry subscriber credentials (query tokens,
 * user info), points at a local file, or belongs to a password-protected show (now, or
 * when the note was made), so neither URL may leave the device in an export or share.
 * Covers every case `isPrivateFeedUrl` (discovery) flags, through the shared
 * `classifyFeedPrivacy` rules.
 */
export function isPrivateNoteSource(
  note: Pick<EpisodeNote, 'feedUrl' | 'mediaUrl' | 'authenticatedFeed' | 'isPrivateFeed'>
): boolean {
  if (note.authenticatedFeed || note.isPrivateFeed) return true;
  return isPrivateEpisodeForNotes({ feedUrl: note.feedUrl, mediaUrl: note.mediaUrl });
}

// ---------------------------------------------------------------------------
// Anonymous Pay-As-You-Go Credit Wallet & Pricing Helpers
// ---------------------------------------------------------------------------

/** Exact match to the server's credit key format: `pine_` + 64 lowercase hex chars. */
const CREDIT_KEY_RE = /^pine_[a-f0-9]{64}$/;
const INVOICE_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const BOLT11_RE = /^ln(bc|tb|bcrt)[a-z0-9]+$/i;

export function isValidCreditKey(value: unknown): value is string {
  return typeof value === 'string' && normalizeCreditKey(value) !== null;
}

export function normalizeCreditKey(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '')
    .trim()
    .replace(/^["'“”‘’`]+/, '')
    .replace(/^Bearer\s+/i, '')
    .replace(/[\s"'“”‘’`]+/g, '')
    .toLowerCase();
  return CREDIT_KEY_RE.test(cleaned) ? cleaned : null;
}

export function microsToUsd(micros: number): number {
  if (!Number.isFinite(micros) || micros <= 0) return 0;
  return micros / MICROS_PER_USD;
}

export function usdToMicros(usd: number): number {
  if (!Number.isFinite(usd) || usd <= 0) return 0;
  return Math.round(usd * MICROS_PER_USD);
}

export function formatUsd(usd: number, opts?: { showSubCent?: boolean }): string {
  const safe = Number.isFinite(usd) && usd > 0 ? usd : 0;
  if (opts?.showSubCent && safe > 0 && safe < 0.01) {
    return `$${safe.toFixed(4).replace(/0+$/, '').replace(/\.$/, '')}`;
  }
  return `$${safe.toFixed(2)}`;
}

export function formatUsdFromMicros(
  micros: number,
  opts?: { showSubCent?: boolean }
): string {
  return formatUsd(microsToUsd(micros), opts);
}

export function hasUsableCredits(wallet: NotesWalletState | null | undefined): boolean {
  if (!wallet) return false;
  return Boolean(isValidCreditKey(wallet.creditKey) && wallet.balanceMicros > 0);
}

/**
 * Determines whether Pine may submit a NEW episode to the Pine Notes server.
 * When balance hits $0 (or no credit key), new server jobs are blocked — while
 * 100% of existing notes, transcripts, local search, and Markdown exports remain
 * accessible forever!
 */
export function canQueueNewNoteJob(
  wallet: NotesWalletState | null | undefined,
  options?: { allowZeroBalanceLookupOnly?: boolean }
): boolean {
  if (!wallet || !isValidCreditKey(wallet.creditKey)) return false;
  if (options?.allowZeroBalanceLookupOnly) return true;
  return wallet.balanceMicros > 0;
}

/**
 * Deduplicates and canonicalizes a list of excluded podcast feed URLs
 * (stripping query tokens/userinfo/trailing slashes so persisted preferences
 * stay compact and never store private feed credentials).
 */
export function normalizeExcludedFeedUrls(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const canon = canonicalizeUrlWithoutQuery(item, true);
    if (!canon || seen.has(canon)) continue;
    seen.add(canon);
    out.push(canon);
  }
  return out;
}

/**
 * Returns true if the given podcast `feedUrl` matches any feed in `excludedFeedUrls`
 * using canonicalized URL comparison (case-insensitive scheme/host, ignoring query
 * strings, fragments, userinfo, and trailing slashes).
 */
export function isPodcastExcludedFromNotes(
  feedUrl: string | null | undefined,
  excludedFeedUrls: readonly string[] | null | undefined
): boolean {
  if (!feedUrl || !excludedFeedUrls || excludedFeedUrls.length === 0) {
    return false;
  }
  const target = canonicalizeUrlWithoutQuery(feedUrl, true);
  if (!target) return false;
  return excludedFeedUrls.some(
    (entry) => typeof entry === 'string' && canonicalizeUrlWithoutQuery(entry, true) === target
  );
}

/**
 * Pure helper that toggles (or explicitly sets) exclusion for a canonicalized
 * podcast `feedUrl`, returning a new deduplicated `excludedFeedUrls` array.
 */
export function toggleExcludedFeedUrl(
  excludedFeedUrls: readonly string[] | null | undefined,
  feedUrl: string,
  excluded?: boolean
): string[] {
  const existing = normalizeExcludedFeedUrls(excludedFeedUrls ?? []);
  const target = canonicalizeUrlWithoutQuery(feedUrl, true);
  if (!target) return existing;

  const isCurrentlyExcluded = existing.includes(target);
  const shouldExclude = excluded !== undefined ? excluded : !isCurrentlyExcluded;

  if (shouldExclude) {
    return isCurrentlyExcluded ? existing : [...existing, target];
  }
  return existing.filter((u) => u !== target);
}

export function shouldAutoQueueEpisodeForNotes(params: {
  wallet: NotesWalletState | null | undefined;
  preferences: NotesPreferences;
  feedUrl?: string;
  mediaUrl?: string;
  username?: string;
  hasPassword?: boolean;
  isImportedMedia?: boolean;
  existingNoteStatus?: NoteStatus;
}): {
  action: 'queue_now' | 'skip';
  reason: string;
} {
  if (params.existingNoteStatus === 'ready' || params.existingNoteStatus === 'queued' || params.existingNoteStatus === 'processing') {
    return { action: 'skip', reason: 'already_captured' };
  }
  if (params.existingNoteStatus === 'failed') {
    return { action: 'skip', reason: 'previous_failure' };
  }

  if (isPodcastExcludedFromNotes(params.feedUrl, params.preferences.excludedFeedUrls)) {
    return { action: 'skip', reason: 'podcast_excluded' };
  }

  const mediaTrimmed = (params.mediaUrl ?? '').trim();
  if (
    params.isImportedMedia ||
    !mediaTrimmed ||
    !/^https?:\/\//i.test(mediaTrimmed)
  ) {
    return { action: 'skip', reason: 'local_media' };
  }

  const isPrivate = isPrivateEpisodeForNotes({
    feedUrl: params.feedUrl,
    mediaUrl: params.mediaUrl,
    username: params.username,
    hasPassword: params.hasPassword,
    isImportedMedia: params.isImportedMedia,
  });
  if (isPrivate && params.preferences.skipPrivateFeeds) {
    return { action: 'skip', reason: 'private_feed' };
  }

  if (!params.preferences.autoCaptureListened) {
    return { action: 'skip', reason: 'auto_capture_disabled' };
  }

  // Nothing is queued silently without credits; the Notes screens offer Add credits.
  if (!hasUsableCredits(params.wallet)) {
    return { action: 'skip', reason: 'insufficient_credits' };
  }

  return { action: 'queue_now', reason: 'credits_available' };
}

/**
 * Estimates per-episode credit cost in micros using the active pricing schedule
 * Used for instant offline backfill previews.
 */
export function estimateEpisodeCostMicros(
  durationSec: number,
  hasTranscriptUrl = false,
  cached = false,
  pricing: NotesPricingInfo = DEFAULT_NOTES_PRICING
): number {
  const safeDuration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 1800;
  const hours = Math.max(0.05, safeDuration / 3600);
  const rateUsd = hasTranscriptUrl
    ? pricing.estPerHourWithTranscriptUsd
    : pricing.estPerHourAudioUsd;
  const fresh = Math.max(usdToMicros(0.002), usdToMicros(hours * rateUsd));
  // Episodes someone has already prepared are half price.
  return cached ? Math.max(1, Math.ceil(fresh * 0.5)) : fresh;
}

export function estimateBackfillLocally(
  episodes: BackfillEpisodeInput[],
  pricing: NotesPricingInfo = DEFAULT_NOTES_PRICING
): BackfillEstimateResult {
  const perEpisode: BackfillPerEpisodeEstimate[] = episodes.map((ep) => ({
    episodeKey: ep.episodeKey,
    cached: false,
    estimatedMicros: estimateEpisodeCostMicros(
      ep.durationSec,
      Boolean(ep.hasTranscriptUrl),
      false,
      pricing
    ),
  }));
  const totalEstimatedMicros = perEpisode.reduce(
    (sum, item) => sum + item.estimatedMicros,
    0
  );
  return {
    totalEstimatedMicros,
    totalEstimatedUsd: microsToUsd(totalEstimatedMicros),
    cachedCount: 0,
    freshCount: perEpisode.length,
    source: 'local_estimate',
    perEpisode,
  };
}

// ---------------------------------------------------------------------------
// Markdown Generator & Export Utilities
// ---------------------------------------------------------------------------

export function formatTimestampSec(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const total = Math.floor(sec);
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hours > 0) {
    return `${hours}:${pad(mins)}:${pad(secs)}`;
  }
  return `${pad(mins)}:${pad(secs)}`;
}

function yamlEscapeScalar(value: string): string {
  const cleaned = value.replace(/\r?\n/g, ' ').trim();
  const escaped = cleaned.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function stripMarkdownImageBeacons(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<img\b[^>]*>/gi, '');
}

function escapeMarkdownInline(raw: string): string {
  return stripMarkdownImageBeacons(raw).replace(/[\r\n]+/g, ' ').trim();
}

function escapeMarkdownLinkLabel(raw: string): string {
  return escapeMarkdownInline(raw).replace(/([\[\]])/g, '\\$1');
}

function escapeMarkdownLinkUrl(raw: string): string {
  return raw.trim().replace(/\s+/g, '%20').replace(/\)/g, '%29');
}

function formatIsoDateOnly(epochMs: number): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return '';
  try {
    return new Date(epochMs).toISOString().slice(0, 10);
  } catch {
    return '';
  }
}

function formatIsoTimestamp(epochMs: number): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return '';
  try {
    return new Date(epochMs).toISOString();
  } catch {
    return '';
  }
}

function sanitizeTag(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^#+/, '')
    .replace(/[^a-z0-9/_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Generates a clean, filesystem-safe Markdown `.md` filename:
 * e.g. `2025-05-14 - Darknet Diaries - Episode Title.md`
 */
export function buildNoteFilename(
  note: Pick<EpisodeNote, 'podcastTitle' | 'episodeTitle' | 'publishedAt' | 'episodeKey'>
): string {
  const datePrefix = formatIsoDateOnly(note.publishedAt);
  const cleanPart = (s: string, maxLen: number) =>
    s
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, maxLen)
      .trim();

  const podcastPart = cleanPart(note.podcastTitle || 'Podcast', 40);
  const episodePart = cleanPart(note.episodeTitle || note.episodeKey.slice(0, 12), 68);
  const parts = [datePrefix, podcastPart, episodePart].filter(Boolean);
  const base = parts.join(' - ') || `spruce-note-${note.episodeKey.slice(0, 10)}`;
  return `${base}.md`;
}

/**
 * Resolves a collision-free Markdown `.md` filename when another episode already
 * occupies `baseFilename` on disk. Returns `baseFilename` if unclaimed or owned
 * by the same `episodeKey`, otherwise appends a short deterministic key suffix.
 */
export function resolveUniqueNoteFilename(
  baseFilename: string,
  episodeKey: string,
  existingContentAtBase: string | null | undefined
): string {
  if (
    !existingContentAtBase ||
    existingContentAtBase.includes(`episode_key: "${episodeKey}"`)
  ) {
    return baseFilename;
  }
  const stem = baseFilename.replace(/\.md$/i, '');
  const suffix = ` (${episodeKey.slice(0, 6)})`;
  if (stem.endsWith(suffix)) {
    return `${stem}.md`;
  }
  return `${stem}${suffix}.md`;
}

/**
 * 100% On-Device Bookmark <-> Notes & Transcript Correlation (ZERO bookmark data
 * ever leaves the device!).
 *
 * For each saved episode bookmark, finds:
 *  - The exact transcript segment containing `positionSec = positionMs / 1000`
 *    (or closest segment within ±contextWindowSec)
 *  - Immediate surrounding transcript context (±18s by default)
 *  - Nearest note highlight within ±45s (if any)
 */
export function correlateBookmarksWithNote(
  bookmarks: BookmarkLike[],
  note: EpisodeNote,
  options?: {
    contextWindowSec?: number;
    highlightWindowSec?: number;
  }
): CorrelatedBookmark[] {
  if (!bookmarks || bookmarks.length === 0) return [];

  const contextWindowSec = options?.contextWindowSec ?? 18;
  const highlightWindowSec = options?.highlightWindowSec ?? 45;
  const transcript = note.transcript ?? [];
  const highlights = note.highlights ?? [];

  const sorted = [...bookmarks].sort((a, b) => a.positionMs - b.positionMs);

  return sorted.map((bookmark) => {
    const positionSec = Math.max(0, (bookmark.positionMs || 0) / 1000);
    const labelText = (bookmark.label ?? '').trim();
    const noteText = (bookmark.note ?? '').trim();
    const displayLabel =
      labelText && noteText && labelText !== noteText
        ? `${labelText} — ${noteText}`
        : labelText || noteText || `Bookmark at ${formatTimestampSec(positionSec)}`;

    // 1. Find exact containing transcript segment or closest segment within context window
    let matchedSegmentIndex: number | null = null;
    let bestDist = Infinity;

    for (let i = 0; i < transcript.length; i++) {
      const seg = transcript[i];
      const segStart = seg.startSec;
      const segEnd = seg.endSec > segStart ? seg.endSec : segStart + 5;
      if (positionSec >= segStart && positionSec <= segEnd) {
        matchedSegmentIndex = i;
        bestDist = 0;
        break;
      }
      const dist =
        positionSec < segStart ? segStart - positionSec : positionSec - segEnd;
      if (dist < bestDist && dist <= contextWindowSec) {
        bestDist = dist;
        matchedSegmentIndex = i;
      }
    }

    const matchedSegment =
      matchedSegmentIndex !== null ? transcript[matchedSegmentIndex] : null;

    // 2. Gather immediate surrounding context window (±contextWindowSec)
    const winStart = Math.max(0, positionSec - contextWindowSec);
    const winEnd = positionSec + contextWindowSec;
    const contextSegments = transcript.filter((seg) => {
      const segEnd = seg.endSec > seg.startSec ? seg.endSec : seg.startSec + 4;
      return segEnd >= winStart && seg.startSec <= winEnd;
    });

    let contextQuote = '';
    let contextStartSec: number | null = null;
    if (contextSegments.length > 0) {
      contextStartSec = contextSegments[0].startSec;
      const joined = contextSegments
        .map((s) => s.text.trim())
        .filter(Boolean)
        .join(' ');
      contextQuote = joined.length > 320 ? `${joined.slice(0, 317)}…` : joined;
    } else if (matchedSegment) {
      contextStartSec = matchedSegment.startSec;
      contextQuote = matchedSegment.text.trim();
    }

    // 3. Find nearest highlight within ±highlightWindowSec
    let nearestHighlight: NoteHighlight | null = null;
    let nearestHighlightDeltaSec: number | null = null;

    for (const hl of highlights) {
      const delta = Math.abs(hl.timeSec - positionSec);
      if (
        delta <= highlightWindowSec &&
        (nearestHighlightDeltaSec === null || delta < nearestHighlightDeltaSec)
      ) {
        nearestHighlight = hl;
        nearestHighlightDeltaSec = Math.round(delta);
      }
    }

    return {
      bookmark,
      positionSec,
      displayLabel,
      matchedSegmentIndex,
      matchedSegment,
      contextQuote,
      contextStartSec,
      nearestHighlight,
      nearestHighlightDeltaSec,
    };
  });
}

/**
 * Generates a Markdown (`.md`) document with clean YAML frontmatter
 * and all canonical Pine Notes sections (including `## Your Bookmarks` when the user
 * has saved on-device bookmarks for this episode!):
 *  - `## TL;DR`
 *  - `## Key Highlights` (with `[MM:SS]` timestamps)
 *  - `## Your Bookmarks` (optional, when episode bookmarks exist)
 *  - `## Books, Tools & People Mentioned`
 *  - `## Important Links & Resources`
 *  - `## Figures, Stats & Notable Quotes`
 *  - `## Full Transcript` (timestamped `[MM:SS]` segments)
 */
export function generateNoteMarkdown(
  note: EpisodeNote,
  bookmarks?: BookmarkLike[]
): string {
  const baseTags = ['podcast', 'spruce-notes'];
  const extraTags = (note.tags ?? []).map(sanitizeTag).filter(Boolean);
  const allTags = Array.from(new Set([...baseTags, ...extraTags]));
  const sourceUrlLines = isPrivateNoteSource(note)
    ? []
    : [
        `audio_url: ${yamlEscapeScalar(note.mediaUrl || '')}`,
        `feed_url: ${yamlEscapeScalar(note.feedUrl || '')}`,
      ];

  const frontmatterLines = [
    '---',
    `title: ${yamlEscapeScalar(note.episodeTitle || 'Untitled Episode')}`,
    `podcast: ${yamlEscapeScalar(note.podcastTitle || 'Unknown Podcast')}`,
    `published: ${yamlEscapeScalar(formatIsoDateOnly(note.publishedAt))}`,
    `listened_at: ${yamlEscapeScalar(formatIsoTimestamp(note.listenedAt || note.createdAt))}`,
    `episode_key: ${yamlEscapeScalar(note.episodeKey)}`,
    ...sourceUrlLines,
    'generator: "Spruce"',
    `tags: [${allTags.join(', ')}]`,
    '---',
  ];

  const sections: string[] = [
    frontmatterLines.join('\n'),
    '',
    `# ${escapeMarkdownInline(note.episodeTitle || 'Untitled Episode')}`,
    '',
    `> **Podcast:** ${escapeMarkdownInline(note.podcastTitle || 'Unknown Podcast')}${
      note.publishedAt ? ` • **Published:** ${formatIsoDateOnly(note.publishedAt)}` : ''
    }${note.durationSec > 0 ? ` • **Duration:** ${formatTimestampSec(note.durationSec)}` : ''}`,
    '',
    '## TL;DR',
    '',
    stripMarkdownImageBeacons(note.summary?.trim() || '') || '_No summary available yet._',
    '',
    '## Key Highlights',
    '',
  ];

  if (note.highlights && note.highlights.length > 0) {
    for (const h of note.highlights) {
      const ts = formatTimestampSec(h.timeSec);
      sections.push(`- **[${ts}]** ${escapeMarkdownInline(h.text)}`);
    }
  } else {
    sections.push('- _No key highlights extracted._');
  }

  const correlatedBookmarks =
    bookmarks && bookmarks.length > 0
      ? correlateBookmarksWithNote(bookmarks, note)
      : [];
  if (correlatedBookmarks.length > 0) {
    sections.push('', '## Your Bookmarks', '');
    for (const cb of correlatedBookmarks) {
      const ts = formatTimestampSec(cb.positionSec);
      sections.push(`- **[${ts}]** ${escapeMarkdownInline(cb.displayLabel)}`);
      if (cb.contextQuote) {
        sections.push(`  > "${escapeMarkdownInline(cb.contextQuote)}"`);
      }
      if (cb.nearestHighlight) {
        sections.push(
          `  - _Related highlight [${formatTimestampSec(cb.nearestHighlight.timeSec)}]:_ ${escapeMarkdownInline(cb.nearestHighlight.text)}`
        );
      }
    }
  }

  sections.push('', '## Books, Tools & People Mentioned', '');
  const books = (note.booksAndTools ?? []).map((b) => escapeMarkdownInline(b)).filter(Boolean);
  const people = (note.peopleAndOrgs ?? []).map((p) => escapeMarkdownInline(p)).filter(Boolean);
  if (books.length > 0) {
    sections.push('### Books & Tools', '');
    for (const item of books) {
      sections.push(`- ${item}`);
    }
    if (people.length > 0) sections.push('');
  }
  if (people.length > 0) {
    sections.push('### People & Organizations', '');
    for (const person of people) {
      sections.push(`- ${person}`);
    }
  }
  if (books.length === 0 && people.length === 0) {
    sections.push('- _None noted._');
  }

  sections.push('', '## Important Links & Resources', '');
  if (note.links && note.links.length > 0) {
    for (const link of note.links) {
      const label = escapeMarkdownLinkLabel(link.label || link.url);
      const url = escapeMarkdownLinkUrl(link.url);
      if (url) {
        sections.push(`- [${label}](${url})`);
      }
    }
  } else {
    sections.push('- _No external links extracted._');
  }

  sections.push('', '## Figures, Stats & Notable Quotes', '');
  if (note.figuresAndQuotes && note.figuresAndQuotes.length > 0) {
    for (const q of note.figuresAndQuotes) {
      const prefix =
        q.timeSec !== undefined && Number.isFinite(q.timeSec)
          ? `**[${formatTimestampSec(q.timeSec)}]** `
          : '';
      const speaker = q.speaker?.trim() ? ` — _${escapeMarkdownInline(q.speaker)}_` : '';
      sections.push(`> ${prefix}${escapeMarkdownInline(q.text)}${speaker}`, '');
    }
  } else {
    sections.push('_No notable figures or quotes extracted._', '');
  }

  sections.push('## Full Transcript', '');
  const cleanTranscript = stripAdSegmentsFromTranscript(note.transcript, note.adSegments);
  if (cleanTranscript.length > 0) {
    for (const seg of cleanTranscript) {
      const ts = formatTimestampSec(seg.startSec);
      const speaker = seg.speaker?.trim() ? `**${escapeMarkdownInline(seg.speaker)}:** ` : '';
      sections.push(`**[${ts}]** ${speaker}${escapeMarkdownInline(seg.text)}`, '');
    }
  } else {
    sections.push('_Transcript unavailable._', '');
  }

  return sections.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

/** Alias matching `renderEpisodeNoteMarkdown(note, bookmarks?)`. */
export const renderEpisodeNoteMarkdown = generateNoteMarkdown;

/**
 * Generates a consolidated Markdown archive of all ready notes
 * for 1-tap bulk export via the OS Share Sheet.
 */
export function generateBulkMarkdownDigest(
  notes: EpisodeNote[],
  bookmarksByEpisodeKey?: Record<string, BookmarkLike[]>,
  renderNote?: (note: EpisodeNote, bookmarks?: BookmarkLike[]) => string
): string {
  const ready = notes.filter((n) => n.status === 'ready');
  const exportedAt = new Date().toISOString();
  const header = [
    '---',
    'title: "Notes & Transcripts Export"',
    `exported_at: "${exportedAt}"`,
    `note_count: ${ready.length}`,
    'generator: "Spruce"',
    'tags: [podcast, spruce-notes, export]',
    '---',
    '',
    `# Notes & Transcripts Archive (${ready.length} Episode${ready.length === 1 ? '' : 's'})`,
    '',
  ].join('\n');

  if (ready.length === 0) return header;

  const bodies = ready.map((note) => {
    const bms = bookmarksByEpisodeKey?.[note.episodeKey];
    const md = renderNote ? renderNote(note, bms) : generateNoteMarkdown(note, bms);
    return `<!-- FILE: ${buildNoteFilename(note)} -->\n\n${md}`;
  });

  return `${header}\n---\n\n${bodies.join('\n---\n\n')}`;
}

// ---------------------------------------------------------------------------
// Stage 1: Temporal Natural-Language Query Parser + Local BM25 / Phrase Search
// ---------------------------------------------------------------------------

const MONTH_NAMES: Record<string, number> = {
  january: 0,
  jan: 0,
  february: 1,
  feb: 1,
  march: 2,
  mar: 2,
  april: 3,
  apr: 3,
  may: 4,
  june: 5,
  jun: 5,
  july: 6,
  jul: 6,
  august: 7,
  aug: 7,
  september: 8,
  sept: 8,
  sep: 8,
  october: 9,
  oct: 9,
  november: 10,
  nov: 10,
  december: 11,
  dec: 11,
};

const WORD_NUMBERS: Record<string, number> = {
  a: 1,
  an: 1,
  one: 1,
  couple: 2,
  two: 2,
  few: 3,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  eighteen: 18,
};

function makeDateRange(startMs: number, endMs: number, label: string): SearchDateRange {
  return {
    startMs,
    endMs,
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
    label,
  };
}

/**
 * Parses natural-language temporal expressions from a query like:
 *  - `"the podcast that mentioned cutting knives some time last year"`
 *  - `"in 2025"`, `"last month"`, `"6 months ago"`, `"two weeks ago"`, `"January 2025"`
 * Returns the resolved UTC date window AND the cleaned semantic query string.
 */
export function parseTemporalQuery(
  query: string,
  nowMs = Date.now()
): ParsedTemporalQuery {
  const originalQuery = query.trim();
  if (!originalQuery) {
    return { originalQuery: '', cleanedQuery: '' };
  }

  const now = new Date(nowMs);
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();

  let dateRange: SearchDateRange | undefined;
  let cleaned = originalQuery;

  const stripMatch = (re: RegExp, fn: (m: RegExpMatchArray) => SearchDateRange | undefined) => {
    if (dateRange) return;
    const m = cleaned.match(re);
    if (!m) return;
    const range = fn(m);
    if (range) {
      dateRange = range;
      cleaned = cleaned.replace(re, ' ').replace(/\s+/g, ' ').trim();
    }
  };

  // 1. "<Month> <YYYY>" e.g. "in January 2025" or "March 2024"
  stripMatch(
    /\b(?:in\s+|during\s+|from\s+|around\s+)?(january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sept|sep|october|oct|november|nov|december|dec)\s+(20\d{2})\b/i,
    (m) => {
      const mIdx = MONTH_NAMES[m[1].toLowerCase()];
      const y = parseInt(m[2], 10);
      if (mIdx === undefined || !Number.isFinite(y)) return undefined;
      const start = Date.UTC(y, mIdx, 1, 0, 0, 0, 0);
      const end = Date.UTC(y, mIdx + 1, 0, 23, 59, 59, 999);
      return makeDateRange(start, end, `${m[1]} ${y}`);
    }
  );

  // 2. "<Month> (of) last year"
  stripMatch(
    /\b(?:in\s+|during\s+)?(january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sept|sep|october|oct|november|nov|december|dec)(?:\s+of)?\s+last\s+year\b/i,
    (m) => {
      const mIdx = MONTH_NAMES[m[1].toLowerCase()];
      if (mIdx === undefined) return undefined;
      const y = year - 1;
      const start = Date.UTC(y, mIdx, 1, 0, 0, 0, 0);
      const end = Date.UTC(y, mIdx + 1, 0, 23, 59, 59, 999);
      return makeDateRange(start, end, `${m[1]} ${y}`);
    }
  );

  // 3. "N days/weeks/months/years ago" or "a couple months ago"
  stripMatch(
    /\b(?:about\s+|around\s+|roughly\s+)?(?:a\s+couple(?:\s+of)?\s+|(\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|eighteen|couple|few)\s+)(day|days|week|weeks|month|months|year|years)\s+ago\b/i,
    (m) => {
      const rawQty = (m[1] ?? 'couple').toLowerCase();
      const qty = /^\d+$/.test(rawQty) ? parseInt(rawQty, 10) : (WORD_NUMBERS[rawQty] ?? 1);
      const unit = m[2].toLowerCase();
      const dayMs = 86_400_000;
      let centerOffsetMs = 0;
      let windowPadMs = 0;
      if (unit.startsWith('day')) {
        centerOffsetMs = qty * dayMs;
        windowPadMs = Math.max(2, Math.ceil(qty * 0.5)) * dayMs;
      } else if (unit.startsWith('week')) {
        centerOffsetMs = qty * 7 * dayMs;
        windowPadMs = Math.max(7, Math.ceil(qty * 3.5)) * dayMs;
      } else if (unit.startsWith('month')) {
        centerOffsetMs = qty * 30 * dayMs;
        windowPadMs = Math.max(30, Math.ceil(qty * 15)) * dayMs;
      } else if (unit.startsWith('year')) {
        centerOffsetMs = qty * 365 * dayMs;
        windowPadMs = 180 * dayMs;
      }
      const center = nowMs - centerOffsetMs;
      return makeDateRange(
        center - windowPadMs,
        Math.min(nowMs, center + windowPadMs),
        `${qty} ${unit} ago`
      );
    }
  );

  // 4. "(some time / sometime) last year"
  stripMatch(/\b(?:some\s*time\s+|back\s+|during\s+|in\s+)?last\s+year\b/i, () => {
    const targetYear = year - 1;
    return makeDateRange(
      Date.UTC(targetYear, 0, 1, 0, 0, 0, 0),
      Date.UTC(targetYear, 11, 31, 23, 59, 59, 999),
      `Last year (${targetYear})`
    );
  });

  // 5. "this year"
  stripMatch(/\b(?:some\s*time\s+|earlier\s+|during\s+|in\s+)?this\s+year\b/i, () => {
    return makeDateRange(
      Date.UTC(year, 0, 1, 0, 0, 0, 0),
      Date.UTC(year, 11, 31, 23, 59, 59, 999),
      `This year (${year})`
    );
  });

  // 6. "last month"
  stripMatch(/\b(?:some\s*time\s+|during\s+|in\s+)?last\s+month\b/i, () => {
    const start = Date.UTC(year, month - 1, 1, 0, 0, 0, 0);
    const end = Date.UTC(year, month, 0, 23, 59, 59, 999);
    return makeDateRange(start, end, 'Last month');
  });

  // 7. "this month"
  stripMatch(/\b(?:during\s+|in\s+)?this\s+month\b/i, () => {
    const start = Date.UTC(year, month, 1, 0, 0, 0, 0);
    const end = Date.UTC(year, month + 1, 0, 23, 59, 59, 999);
    return makeDateRange(start, end, 'This month');
  });

  // 8. "last week"
  stripMatch(/\b(?:during\s+|in\s+)?last\s+week\b/i, () => {
    return makeDateRange(nowMs - 14 * 86_400_000, nowMs - 3 * 86_400_000, 'Last week');
  });

  // 9. "this week"
  stripMatch(/\b(?:earlier\s+|during\s+)?this\s+week\b/i, () => {
    return makeDateRange(nowMs - 7 * 86_400_000, nowMs, 'This week');
  });

  // 10. "yesterday"
  stripMatch(/\byesterday\b/i, () => {
    const start = Date.UTC(year, month, now.getUTCDate() - 1, 0, 0, 0, 0);
    const end = Date.UTC(year, month, now.getUTCDate() - 1, 23, 59, 59, 999);
    return makeDateRange(start, end, 'Yesterday');
  });

  // 11. Explicit 4-digit year ("in 2025", "from 2024", "during 2023")
  stripMatch(/\b(?:in|from|during|around|circa)\s+(20\d{2})\b/i, (m) => {
    const y = parseInt(m[1], 10);
    if (y < 2000 || y > year + 1) return undefined;
    return makeDateRange(
      Date.UTC(y, 0, 1, 0, 0, 0, 0),
      Date.UTC(y, 11, 31, 23, 59, 59, 999),
      `In ${y}`
    );
  });

  // Remove conversational lead-in filler phrases so BM25 focuses on real concepts
  const cleanedQuery = cleaned
    .replace(
      /^(?:find\s+|search\s+for\s+|show\s+me\s+|what\s+was\s+|which\s+was\s+)?(?:the\s+)?(?:podcast|episode|show|one)\s+(?:that|where|which|about)\s+(?:they\s+|someone\s+|the\s+host\s+)?(?:mentioned|talked\s+about|discussed|spoke\s+about|covered|recommended)?\s*/i,
      ''
    )
    .replace(/\b(?:some\s*time|sometime)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return {
    originalQuery,
    cleanedQuery: dateRange ? cleanedQuery : cleanedQuery || cleaned || originalQuery,
    dateRange,
  };
}

const SEARCH_STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'in', 'on', 'at', 'to', 'for', 'of', 'with',
  'by', 'from', 'as', 'is', 'was', 'were', 'are', 'be', 'been', 'being', 'that', 'this',
  'these', 'those', 'it', 'its', 'they', 'them', 'their', 'we', 'our', 'you', 'your',
  'he', 'him', 'his', 'she', 'her', 'me', 'my', 'i', 'all', 'give', 'list', 'get',
  'about', 'into', 'over', 'after', 'before', 'some', 'sometime', 'time', 'times',
  'podcast', 'podcasts', 'episode', 'episodes', 'show', 'shows', 'audio', 'clip', 'clips',
  'topic', 'topics', 'covered', 'listened', 'listen', 'mentioned', 'mention', 'talked',
  'talking', 'discussed', 'spoke', 'said', 'where', 'when', 'which', 'what', 'who',
  'how', 'did', 'does', 'do', 'has', 'have', 'had', 'can', 'could', 'would', 'should',
  'find', 'search',
]);

const SHORT_TOPIC_EXPANSIONS: Record<string, string[]> = {
  ai: ['ai', 'artificial intelligence', 'llm', 'llms', 'machine learning', 'neural', 'model', 'models', 'agent', 'agents', 'gpt', 'claude', 'deepseek'],
  btc: ['btc', 'bitcoin'],
  ln: ['lightning', 'bolt11', 'sats'],
};

function escapeRegexLiteral(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Matches a term against text safely:
 *  - For short terms (<= 3 chars, like `"AI"` or `"BTC"`), enforces strict word boundaries
 *    so `"AI"` NEVER false-matches `"said"`, `"chair"`, `"email"`, or `"wait"`!
 *  - For longer terms, supports case-insensitive substring or normalized token match.
 */
export function matchesTermInText(text: string, term: string): boolean {
  const cleanTerm = term.trim().toLowerCase();
  if (!cleanTerm || !text) return false;
  if (cleanTerm.length <= 3) {
    const re = new RegExp(`\\b${escapeRegexLiteral(cleanTerm)}\\b`, 'i');
    return re.test(text);
  }
  const lower = text.toLowerCase();
  if (lower.includes(cleanTerm)) return true;
  const termTokens = tokenizeSearchText(cleanTerm);
  if (termTokens.length === 0) return false;
  const textTokenSet = new Set(tokenizeSearchText(text));
  return termTokens.every((t) => textTokenSet.has(t));
}

function expandTopicTermLocally(term: string): string[] {
  const lower = term.trim().toLowerCase();
  if (!lower) return [];
  const expanded = SHORT_TOPIC_EXPANSIONS[lower];
  return expanded ? [...expanded] : [term.trim()];
}

function cleanCapturedPhrase(raw: string): string {
  return raw
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    .replace(/[?.!,;:]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parses multi-facet natural-language queries locally (100% offline-capable!), e.g.:
 *  `"give me all the podcasts i listened to that \"calle\" was on and all the topics covered and give me clips of the audio for the times he talked about AI"`
 */
export function parseNaturalSearchIntent(
  query: string,
  nowMs = Date.now()
): ParsedNaturalSearchIntent {
  const temporal = parseTemporalQuery(query, nowMs);
  const raw = query.trim();
  const guestFilters: string[] = [];
  const topicFilters: string[] = [];

  const pushUnique = (arr: string[], val: string) => {
    const cleaned = cleanCapturedPhrase(val);
    if (!cleaned || cleaned.length < 2) return;
    if (SEARCH_STOP_WORDS.has(cleaned.toLowerCase())) return;
    if (!arr.some((x) => x.toLowerCase() === cleaned.toLowerCase())) {
      arr.push(cleaned);
    }
  };

  // 1. Detect guest/person filter clauses: `that "calle" was on`, `with "calle"`, `featuring calle`, etc.
  const guestPatterns: RegExp[] = [
    /\b(?:that|where|which)\s+["'“”]?([A-Za-z0-9][A-Za-z0-9._ -]{1,36}?)["'“”]?\s+(?:was\s+on|appeared\s+on|joined|hosted|guested|is\s+on)\b/gi,
    /\b(?:featuring|guest(?:ing)?|interview(?:ing)?\s+with|podcasts?\s+with|episodes?\s+with)\s+["'“”]?([A-Za-z0-9][A-Za-z0-9._ -]{1,36}?)["'“”]?(?=\s+(?:and|about|covering|where|that|in|from|last|this)\b|[?.!,]|$)/gi,
    /["“]([A-Za-z0-9][A-Za-z0-9._ -]{1,36}?)["”]\s+(?:was\s+on|appeared|episode|podcast)/gi,
  ];
  for (const re of guestPatterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw)) !== null) {
      pushUnique(guestFilters, m[1]);
    }
  }

  // 2. Detect explicit topic clauses for clips/highlights: `talked about AI`, `discussed bitcoin`, `clips ... about AI`
  const topicPatterns: RegExp[] = [
    /\b(?:times\s+(?:he|she|they|[a-z]+)\s+)?(?:talked\s+about|talks?\s+about|discussed|discusses|spoke\s+about|mentions?|mentioned|covered)\s+["'“”]?([A-Za-z0-9][A-Za-z0-9+#/ -]{1,48}?)["'“”]?(?=\s+(?:and\s+(?:give|show|list|find)|some\s*time|last\s+year|this\s+year|in\s+20\d{2})\b|[?.!,]|$)/gi,
    /\b(?:clips?|snippets?|excerpts?|moments?)\s+(?:of\s+the\s+audio\s+)?(?:for|about|on|of)\s+(?:the\s+times\s+(?:he|she|they)\s+(?:talked\s+about|discussed)\s+)?["'“”]?([A-Za-z0-9][A-Za-z0-9+#/ -]{1,48}?)["'“”]?(?=$|[?.!,])/gi,
  ];
  for (const re of topicPatterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw)) !== null) {
      const candidate = cleanCapturedPhrase(m[1]);
      // Skip generic filler matches like "the audio" or "it"
      if (
        candidate &&
        !/^(?:it|that|this|them|everything|all|the\s+audio|topics?)$/i.test(candidate)
      ) {
        pushUnique(topicFilters, candidate);
      }
    }
  }

  const wantsTopics =
    /\b(topics?\s+covered|all\s+(?:the\s+)?topics|what\s+topics|subjects?\s+covered|themes?\s+covered)\b/i.test(
      raw
    ) || /\btopics?\b/i.test(raw);

  const wantsClips =
    /\b(audio\s+clips?|clips?\s+of|give\s+me\s+clips|snippets?|excerpts?|times\s+(?:he|she|they)\s+(?:talked|discussed|mentioned))\b/i.test(
      raw
    ) || /\bclips?\b/i.test(raw);

  return {
    originalQuery: temporal.originalQuery,
    cleanedQuery: temporal.cleanedQuery,
    dateRange: temporal.dateRange,
    guestFilters,
    topicFilters,
    wantsTopics,
    wantsClips,
  };
}

/**
 * Validates and clamps a `[startSec, endSec]` audio clip window:
 *  - `0 <= startSec < endSec`
 *  - `endSec - startSec <= MAX_AUDIO_CLIP_DURATION_SEC` (180s)
 *  - Clamped to `maxDurationSec` when episode duration is known
 */
export function validateClipWindow(
  startSec: number,
  endSec: number,
  maxDurationSec?: number
): { startSec: number; endSec: number } | null {
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec)) return null;
  const start = Math.max(0, Math.floor(startSec));
  let end = Math.ceil(endSec);
  if (maxDurationSec && Number.isFinite(maxDurationSec) && maxDurationSec > 0) {
    if (start >= maxDurationSec) return null;
    end = Math.min(end, Math.ceil(maxDurationSec));
  }
  if (end <= start) return null;
  if (end - start > MAX_AUDIO_CLIP_DURATION_SEC) {
    end = start + MAX_AUDIO_CLIP_DURATION_SEC;
  }
  return { startSec: start, endSec: end };
}

/**
 * Sanitizes and clamps server-returned or locally-extracted audio clips so
 * hallucinated, inverted, or >180s clip timestamps are impossible.
 */
export function sanitizeAudioClips(
  rawClips: unknown,
  maxDurationSec?: number,
  maxClips = 8
): NoteAudioClip[] {
  if (!Array.isArray(rawClips)) return [];
  const out: NoteAudioClip[] = [];
  for (const item of rawClips) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const win = validateClipWindow(
      Number(o.startSec),
      Number(o.endSec),
      maxDurationSec
    );
    if (!win) continue;
    const quote =
      typeof o.quote === 'string' && o.quote.trim()
        ? o.quote.trim().slice(0, 260)
        : '';
    const title =
      typeof o.title === 'string' && o.title.trim()
        ? o.title.trim().slice(0, 100)
        : `Clip ${formatTimestampSec(win.startSec)} – ${formatTimestampSec(win.endSec)}`;
    out.push({
      startSec: win.startSec,
      endSec: win.endSec,
      title,
      quote,
    });
    if (out.length >= maxClips) break;
  }
  return out;
}

const GENERIC_NOTE_TAGS = new Set(['podcast', 'spruce-notes', 'pine-notes', 'export', 'notes']);
const UPPERCASE_ACRONYMS = new Set(['ai', 'llm', 'llms', 'btc', 'ln', 'os', 'ui', 'ux', 'api', 'rss', 'p2p', 'ios', 'v4v', 'ml', 'gpu']);

function formatTopicLabel(raw: string): string {
  const clean = raw.trim().replace(/^#+/, '').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ');
  if (!clean) return '';
  return clean
    .split(' ')
    .map((word) => {
      const lower = word.toLowerCase();
      if (UPPERCASE_ACRONYMS.has(lower)) return lower.toUpperCase();
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(' ');
}

/**
 * Extracts clean, deduplicated human-readable topics covered in a note
 * (works 100% offline from `tags`, `booksAndTools`, and concise `highlights`).
 */
export function extractNoteTopicsCovered(
  note: EpisodeNote,
  maxTopics = 6
): string[] {
  const seen = new Set<string>();
  const topics: string[] = [];

  const push = (raw: string) => {
    const label = formatTopicLabel(raw);
    const key = label.toLowerCase();
    if (!label || key.length < 2 || GENERIC_NOTE_TAGS.has(key) || seen.has(key)) {
      return;
    }
    seen.add(key);
    topics.push(label);
  };

  for (const tag of note.tags ?? []) {
    push(tag);
    if (topics.length >= maxTopics) return topics;
  }
  for (const tool of note.booksAndTools ?? []) {
    if (tool.trim().length <= 40) push(tool);
    if (topics.length >= maxTopics) return topics;
  }
  for (const hl of note.highlights ?? []) {
    const concise = hl.text.split(/[:—–-]/)[0]?.trim() ?? '';
    if (concise.length >= 3 && concise.length <= 44) {
      push(concise);
    }
    if (topics.length >= maxTopics) return topics;
  }
  return topics;
}

/**
 * Extracts topic-specific timestamped transcript slices (`<= 400` chars each, `<= maxSlices`)
 * with ±10s surrounding context AND matching playable `NoteAudioClip[]` windows (clamped `<= 180s`).
 * Runs purely on `note.transcript` (NEVER reads user bookmarks!).
 */
export function extractMatchingTranscriptSlices(
  note: EpisodeNote,
  topicTerms: string[],
  maxSlices = MAX_RERANK_SLICES_PER_CANDIDATE,
  maxSliceChars = MAX_RERANK_SLICE_CHARS
): { slices: NoteTranscriptSlice[]; clips: NoteAudioClip[] } {
  const transcript = stripAdSegmentsFromTranscript(note.transcript, note.adSegments);
  if (transcript.length === 0) return { slices: [], clips: [] };

  const expandedTerms = Array.from(
    new Set(topicTerms.flatMap((t) => expandTopicTermLocally(t)).filter(Boolean))
  );
  if (expandedTerms.length === 0) return { slices: [], clips: [] };

  const matchedIndices: number[] = [];
  for (let i = 0; i < transcript.length; i++) {
    const segText = transcript[i].text;
    if (expandedTerms.some((term) => matchesTermInText(segText, term))) {
      matchedIndices.push(i);
    }
  }

  if (matchedIndices.length === 0) return { slices: [], clips: [] };

  // Group adjacent/nearby matching segments (within 15s gap) into coherent clip windows
  const clusters: Array<{ startIdx: number; endIdx: number }> = [];
  for (const idx of matchedIndices) {
    const prev = clusters[clusters.length - 1];
    if (prev) {
      const prevEndSec = Math.max(
        transcript[prev.endIdx].endSec,
        transcript[prev.endIdx].startSec + 4
      );
      if (transcript[idx].startSec - prevEndSec <= 15) {
        prev.endIdx = idx;
        continue;
      }
    }
    clusters.push({ startIdx: idx, endIdx: idx });
  }

  const slices: NoteTranscriptSlice[] = [];
  const clips: NoteAudioClip[] = [];
  const primaryTopicLabel = topicTerms[0] ? formatTopicLabel(topicTerms[0]) : 'Topic';

  for (const cluster of clusters.slice(0, maxSlices)) {
    const coreStart = transcript[cluster.startIdx].startSec;
    const coreEnd = Math.max(
      transcript[cluster.endIdx].endSec,
      transcript[cluster.endIdx].startSec + 6
    );

    // Include ±10s immediate surrounding transcript context
    let ctxStartIdx = cluster.startIdx;
    while (
      ctxStartIdx > 0 &&
      coreStart - transcript[ctxStartIdx - 1].startSec <= 10
    ) {
      ctxStartIdx--;
    }
    let ctxEndIdx = cluster.endIdx;
    while (
      ctxEndIdx + 1 < transcript.length &&
      transcript[ctxEndIdx + 1].startSec - coreEnd <= 10
    ) {
      ctxEndIdx++;
    }

    const rawStartSec = Math.max(0, Math.floor(transcript[ctxStartIdx].startSec));
    const lastSeg = transcript[ctxEndIdx];
    const rawEndSec = Math.ceil(Math.max(lastSeg.endSec, lastSeg.startSec + 6));
    const win = validateClipWindow(rawStartSec, rawEndSec, note.durationSec || undefined);
    if (!win) continue;

    const combinedText = transcript
      .slice(ctxStartIdx, ctxEndIdx + 1)
      .map((s) => s.text.trim())
      .filter(Boolean)
      .join(' ');
    const sliceText =
      combinedText.length > maxSliceChars
        ? `${combinedText.slice(0, maxSliceChars - 1)}…`
        : combinedText;

    const coreQuote = transcript
      .slice(cluster.startIdx, cluster.endIdx + 1)
      .map((s) => s.text.trim())
      .filter(Boolean)
      .join(' ');
    const quote =
      coreQuote.length > 220 ? `${coreQuote.slice(0, 217)}…` : coreQuote;

    slices.push({
      startSec: win.startSec,
      endSec: win.endSec,
      text: sliceText,
    });
    clips.push({
      startSec: win.startSec,
      endSec: win.endSec,
      title: `${primaryTopicLabel} (${formatTimestampSec(win.startSec)}–${formatTimestampSec(win.endSec)})`,
      quote,
    });
  }

  return { slices, clips };
}

function noteMatchesGuestFilters(note: EpisodeNote, guestFilters: string[]): boolean {
  if (guestFilters.length === 0) return true;
  const haystack = [
    ...(note.peopleAndOrgs ?? []),
    note.episodeTitle || '',
    note.podcastTitle || '',
    note.summary || '',
    ...(note.highlights ?? []).map((h) => h.text),
    ...(note.transcript ?? []).map((s) => `${s.speaker ?? ''} ${s.text}`),
  ].join(' ');
  return guestFilters.some((guest) => matchesTermInText(haystack, guest));
}

function normalizeToken(raw: string): string {
  let t = raw.toLowerCase().replace(/^'+|'+$/g, '');
  if (t.length <= 2) return t;
  // Common English irregulars / plurals / gerunds for resilient podcast search
  if (t.endsWith('ves') && t.length > 4) {
    // knives -> knife, leaves -> leaf (keep stem 'knif' so knife & knives both match!)
    return `${t.slice(0, -3)}f`;
  }
  if (t.endsWith('fe') && t.length > 3) {
    // knife -> knif
    return `${t.slice(0, -2)}f`;
  }
  if (t.endsWith('ies') && t.length > 4) {
    return `${t.slice(0, -3)}y`;
  }
  if (t.endsWith('ing') && t.length > 5) {
    const base = t.slice(0, -3);
    // cutting -> cutt -> cut
    if (base.length >= 3 && base[base.length - 1] === base[base.length - 2]) {
      return base.slice(0, -1);
    }
    return base;
  }
  if (t.endsWith('ed') && t.length > 4) {
    const base = t.slice(0, -2);
    if (base.length >= 3 && base[base.length - 1] === base[base.length - 2]) {
      return base.slice(0, -1);
    }
    return base;
  }
  if (t.endsWith('es') && t.length > 4) {
    return t.slice(0, -2);
  }
  if (t.endsWith('s') && !t.endsWith('ss') && t.length > 3) {
    return t.slice(0, -1);
  }
  return t;
}

export function tokenizeSearchText(
  text: string,
  options?: { keepStopWords?: boolean }
): string[] {
  if (!text) return [];
  // Folding first lets "café" match "cafe" and a curly apostrophe match a straight one.
  const rawMatches = foldCharacters(text).match(/[a-z0-9][a-z0-9'_-]*/g);
  if (!rawMatches) return [];
  const out: string[] = [];
  for (const raw of rawMatches) {
    if (!options?.keepStopWords && SEARCH_STOP_WORDS.has(raw)) continue;
    const norm = normalizeToken(raw);
    if (norm.length >= 2 || /^\d+$/.test(norm)) {
      out.push(norm);
    }
  }
  return out;
}

function noteMatchesDateRange(note: EpisodeNote, range?: SearchDateRange): boolean {
  if (!range || (range.startMs === undefined && range.endMs === undefined)) {
    return true;
  }
  const candidates = [note.listenedAt, note.publishedAt].filter(
    (t) => Number.isFinite(t) && t > 0
  );
  if (candidates.length === 0 && Number.isFinite(note.createdAt) && note.createdAt > 0) {
    candidates.push(note.createdAt);
  }
  if (candidates.length === 0) return false;
  return candidates.some((ts) => {
    if (range.startMs !== undefined && ts < range.startMs) return false;
    if (range.endMs !== undefined && ts > range.endMs) return false;
    return true;
  });
}

function parseIsoDateRange(raw?: SearchDateRange): SearchDateRange | undefined {
  if (!raw) return undefined;
  const startMs =
    raw.startMs !== undefined
      ? raw.startMs
      : raw.startIso
        ? Date.parse(raw.startIso)
        : undefined;
  const endMs =
    raw.endMs !== undefined
      ? raw.endMs
      : raw.endIso
        ? Date.parse(raw.endIso)
        : undefined;
  const validStart = startMs !== undefined && Number.isFinite(startMs) ? startMs : undefined;
  const validEnd = endMs !== undefined && Number.isFinite(endMs) ? endMs : undefined;
  if (validStart === undefined && validEnd === undefined) return undefined;
  return {
    startMs: validStart,
    endMs: validEnd,
    startIso: validStart !== undefined ? new Date(validStart).toISOString() : undefined,
    endIso: validEnd !== undefined ? new Date(validEnd).toISOString() : undefined,
    label: raw.label,
  };
}

type NoteSearchField = ReturnType<typeof buildSearchFieldsForNote>[number] & {
  lowerText: string;
  /** Distinct tokens with their counts: scoring walks these, not every word. */
  tokenCounts: Map<string, number>;
};

interface PreparedNoteSearch {
  bookmarks: BookmarkLike[] | undefined;
  fields: NoteSearchField[];
  counts: Map<string, number>;
  len: number;
}

// Notes are replaced, never mutated, so a note object's tokens never change. Caching them
// keeps each keystroke (and Super Search's related pass) from re-tokenizing every transcript.
const preparedNoteSearchCache = new WeakMap<EpisodeNote, PreparedNoteSearch>();

function prepareNoteForSearch(note: EpisodeNote, bookmarks?: BookmarkLike[]): PreparedNoteSearch {
  const cached = preparedNoteSearchCache.get(note);
  if (cached && cached.bookmarks === bookmarks) return cached;
  const counts = new Map<string, number>();
  let len = 0;
  const fields = buildSearchFieldsForNote(note, bookmarks).map((f) => {
    const tokenCounts = new Map<string, number>();
    for (const tok of f.tokens) {
      tokenCounts.set(tok, (tokenCounts.get(tok) ?? 0) + 1);
      counts.set(tok, (counts.get(tok) ?? 0) + 1);
    }
    len += f.tokens.length;
    return { ...f, lowerText: f.text.toLowerCase(), tokenCounts };
  });
  const prepared = { bookmarks, fields, counts, len };
  preparedNoteSearchCache.set(note, prepared);
  return prepared;
}

function buildSearchFieldsForNote(
  note: EpisodeNote,
  bookmarks?: BookmarkLike[]
): Array<{
  name: string;
  weight: number;
  text: string;
  tokens: string[];
}> {
  const bookmarkText =
    bookmarks && bookmarks.length > 0
      ? `bookmark bookmarked ${bookmarks
          .map((bm) => `${bm.label ?? ''} ${bm.note ?? ''}`.trim())
          .filter(Boolean)
          .join(' ')}`
      : '';

  const fields = [
    { name: 'episode title', weight: 3.5, text: note.episodeTitle || '' },
    { name: 'podcast', weight: 2.2, text: note.podcastTitle || '' },
    { name: 'TL;DR', weight: 2.8, text: note.summary || '' },
    {
      name: 'highlights',
      weight: 3.0,
      text: (note.highlights ?? []).map((h) => h.text).join(' '),
    },
    ...(bookmarkText
      ? [{ name: 'bookmarks', weight: 3.4, text: bookmarkText }]
      : []),
    {
      name: 'books & tools',
      weight: 2.8,
      text: (note.booksAndTools ?? []).join(' '),
    },
    {
      name: 'people',
      weight: 2.5,
      text: (note.peopleAndOrgs ?? []).join(' '),
    },
    {
      name: 'links',
      weight: 2.0,
      text: (note.links ?? []).map((l) => `${l.label} ${l.url}`).join(' '),
    },
    {
      name: 'quotes',
      weight: 2.6,
      text: (note.figuresAndQuotes ?? []).map((q) => q.text).join(' '),
    },
    {
      name: 'tags',
      weight: 2.0,
      text: (note.tags ?? []).join(' '),
    },
    {
      name: 'transcript',
      weight: 2.2,
      text: stripAdSegmentsFromTranscript(note.transcript, note.adSegments)
        .map((s) => s.text)
        .join(' '),
    },
  ];

  return fields.map((f) => ({
    ...f,
    tokens: tokenizeSearchText(f.text),
  }));
}

function findBestSnippetAndTimestamp(
  note: EpisodeNote,
  queryTokens: string[],
  phraseLower: string,
  bookmarks?: BookmarkLike[]
): { quote?: string; timestampSec?: number; matchedIn?: string } {
  const tokenSet = new Set(queryTokens);

  const scoreText = (text: string): number => {
    const lower = text.toLowerCase();
    let s = 0;
    if (phraseLower.length >= 4 && lower.includes(phraseLower)) {
      s += 10;
    }
    const toks = tokenizeSearchText(text);
    const seen = new Set<string>();
    for (const t of toks) {
      if (tokenSet.has(t) && !seen.has(t)) {
        seen.add(t);
        s += 2;
      }
    }
    return s;
  };

  let bestScore = 0;
  let bestQuote: string | undefined;
  let bestTs: number | undefined;
  let matchedIn: string | undefined;

  if (bookmarks && bookmarks.length > 0) {
    const correlated = correlateBookmarksWithNote(bookmarks, note);
    for (const cb of correlated) {
      const combined = `bookmark bookmarked ${cb.displayLabel} ${cb.contextQuote}`;
      const s = scoreText(combined) * 1.4;
      if (s > bestScore) {
        bestScore = s;
        bestQuote = cb.contextQuote
          ? `${cb.displayLabel}: "${cb.contextQuote.slice(0, 160)}"`
          : cb.displayLabel;
        bestTs = Math.floor(cb.positionSec);
        matchedIn = 'bookmark';
      }
    }
  }

  for (const h of note.highlights ?? []) {
    const s = scoreText(h.text) * 1.3;
    if (s > bestScore) {
      bestScore = s;
      bestQuote = h.text.trim();
      bestTs = h.timeSec;
      matchedIn = 'key highlight';
    }
  }

  for (const q of note.figuresAndQuotes ?? []) {
    const s = scoreText(q.text) * 1.25;
    if (s > bestScore) {
      bestScore = s;
      bestQuote = q.text.trim();
      bestTs = q.timeSec;
      matchedIn = 'quote';
    }
  }

  const cleanTranscript = stripAdSegmentsFromTranscript(note.transcript, note.adSegments);
  for (let i = 0; i < cleanTranscript.length; i++) {
    const seg = cleanTranscript[i];
    const s = scoreText(seg.text) * 1.15;
    if (s > bestScore) {
      bestScore = s;
      // Include neighboring segment if current segment is very short
      const nextSeg = cleanTranscript[i + 1];
      const combined =
        seg.text.length < 70 && nextSeg
          ? `${seg.text.trim()} ${nextSeg.text.trim()}`
          : seg.text.trim();
      bestQuote = combined.length > 220 ? `${combined.slice(0, 217)}…` : combined;
      bestTs = seg.startSec;
      matchedIn = 'transcript';
    }
  }

  if (!bestQuote && note.summary) {
    const s = scoreText(note.summary);
    if (s > 0) {
      bestQuote =
        note.summary.length > 220 ? `${note.summary.slice(0, 217)}…` : note.summary.trim();
      matchedIn = 'TL;DR';
    }
  }

  if (!bestQuote) {
    const mentions = [...(note.booksAndTools ?? []), ...(note.peopleAndOrgs ?? [])];
    for (const item of mentions) {
      if (scoreText(item) > 0) {
        bestQuote = `Mentioned: ${item}`;
        matchedIn = 'mentions';
        break;
      }
    }
  }

  return { quote: bestQuote, timestampSec: bestTs, matchedIn };
}

/**
 * Stage 1 On-Device Hybrid BM25 + Phrase + Temporal Search.
 * Works 100% offline and even when credit balance is $0.00!
 */
export function searchNotesLocally(
  notes: EpisodeNote[],
  query: string,
  options?: {
    nowMs?: number;
    expanded?: SearchExpandResult;
    limit?: number;
    bookmarksByEpisodeKey?: Record<string, BookmarkLike[]>;
    /** Only notes that match no typed word, just the expansion terms (Super Search). */
    relatedOnly?: boolean;
  }
): NoteSearchHit[] {
  const trimmed = query.trim();
  if (!trimmed || notes.length === 0) return [];

  const intent = parseNaturalSearchIntent(trimmed, options?.nowMs);
  const expandedRange = parseIsoDateRange(options?.expanded?.dateRange);
  const effectiveRange = expandedRange ?? intent.dateRange;

  const guestFilters = Array.from(
    new Set([
      ...intent.guestFilters,
      ...(options?.expanded?.guestFilters ?? []),
    ].map((s) => s.trim()).filter(Boolean))
  );
  const topicFilters = Array.from(
    new Set([
      ...intent.topicFilters,
      ...(options?.expanded?.topicFilters ?? []),
    ].map((s) => s.trim()).filter(Boolean))
  );
  const wantsTopics = Boolean(intent.wantsTopics || options?.expanded?.wantsTopics);
  const wantsClips = Boolean(intent.wantsClips || options?.expanded?.wantsClips);

  // When explicit guest filters exist (e.g. `that "calle" was on`), restrict candidate pool to matching guests!
  const candidateNotes =
    guestFilters.length > 0
      ? notes.filter((n) => noteMatchesGuestFilters(n, guestFilters))
      : notes;

  if (candidateNotes.length === 0) return [];

  const primaryTokens = Array.from(
    new Set([
      ...tokenizeSearchText(intent.cleanedQuery),
      ...guestFilters.flatMap((g) => tokenizeSearchText(g)),
      ...topicFilters.flatMap((t) => tokenizeSearchText(t)),
    ])
  );
  const expandedTermsRaw = [
    ...(options?.expanded?.keywords ?? []),
    ...(options?.expanded?.synonyms ?? []),
    ...(options?.expanded?.entities ?? []),
    ...topicFilters.flatMap((t) => expandTopicTermLocally(t)),
  ];
  const expandedTokens = Array.from(
    new Set(
      expandedTermsRaw
        .flatMap((term) => tokenizeSearchText(term))
        .filter((t) => !primaryTokens.includes(t))
    )
  );
  const allQueryTokens = [...primaryTokens, ...expandedTokens];
  const phraseLower = intent.cleanedQuery.toLowerCase().trim();

  // If the user ONLY typed a temporal phrase like "last year", return notes in that window
  if (allQueryTokens.length === 0 && effectiveRange) {
    return candidateNotes
      .filter((n) => noteMatchesDateRange(n, effectiveRange))
      .sort((a, b) => (b.listenedAt || b.publishedAt) - (a.listenedAt || a.publishedAt))
      .slice(0, options?.limit ?? 30)
      .map((note) => ({
        note,
        score: 1,
        matchReason: `Matched date window (${effectiveRange.label || 'date filter'})`,
        matchedQuote: note.summary ? note.summary.slice(0, 180) : undefined,
        matchedDateRange: true,
        topicsCovered: wantsTopics ? extractNoteTopicsCovered(note) : undefined,
        source: 'local',
      }));
  }

  if (allQueryTokens.length === 0) return [];

  // Build corpus document frequency for BM25 IDF weighting
  const fieldDocs = candidateNotes.map((note) => {
    const bookmarks = options?.bookmarksByEpisodeKey?.[note.episodeKey];
    return { note, ...prepareNoteForSearch(note, bookmarks) };
  });

  const docCount = fieldDocs.length;
  const df = new Map<string, number>();
  let totalDocLen = 0;

  const docTokenCounts = fieldDocs.map(({ counts, len }) => {
    totalDocLen += len;
    for (const tok of counts.keys()) {
      df.set(tok, (df.get(tok) ?? 0) + 1);
    }
    return { counts, len };
  });

  const avgDocLen = Math.max(1, totalDocLen / Math.max(1, docCount));
  const k1 = 1.4;
  const b = 0.65;

  const clipTerms =
    topicFilters.length > 0
      ? topicFilters
      : wantsClips
        ? primaryTokens.filter(
            (t) => !guestFilters.some((g) => g.toLowerCase().includes(t))
          )
        : [];

  const hits: NoteSearchHit[] = [];

  for (let i = 0; i < fieldDocs.length; i++) {
    const { note, fields } = fieldDocs[i];
    const { len: docLen } = docTokenCounts[i];

    let score = 0;
    const matchedFields = new Set<string>();
    let primaryHitsCount = 0;

    // Score each query token across weighted fields with BM25 TF saturation + IDF
    for (const token of allQueryTokens) {
      const isPrimary = primaryTokens.includes(token);
      const tokenWeight = isPrimary ? 1.0 : 0.48;
      const docFreq = df.get(token) ?? 0;
      const idf = Math.log(1 + (docCount - docFreq + 0.5) / (docFreq + 0.5));

      let tokenMatchedThisDoc = false;

      for (const field of fields) {
        let tf = field.tokenCounts.get(token) ?? 0;
        if (token.length >= 4) {
          for (const [ft, count] of field.tokenCounts) {
            if (ft !== token && ft.startsWith(token)) tf += 0.65 * count;
          }
        }
        if (tf > 0) {
          tokenMatchedThisDoc = true;
          matchedFields.add(field.name);
          const normTf = (tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * docLen) / avgDocLen));
          score += normTf * idf * field.weight * tokenWeight;
        }
      }

      if (tokenMatchedThisDoc && isPrimary) {
        primaryHitsCount += 1;
      }
    }

    if (options?.relatedOnly && primaryHitsCount > 0) continue;

    // Explicit guest match bonus (especially when guest is listed in `peopleAndOrgs` or title)
    if (guestFilters.length > 0) {
      const inPeopleOrTitle = guestFilters.some((g) =>
        matchesTermInText(
          `${(note.peopleAndOrgs ?? []).join(' ')} ${note.episodeTitle} ${note.podcastTitle}`,
          g
        )
      );
      score += inPeopleOrTitle ? 6.0 : 2.5;
      matchedFields.add('guest');
    }

    // Exact phrase match bonus
    if (phraseLower.length >= 4) {
      for (const field of fields) {
        if (field.lowerText.includes(phraseLower)) {
          score += 3.5 * field.weight;
          matchedFields.add(field.name);
        }
      }
    }

    // Multi-term coverage boost (documents matching ALL primary keywords rank much higher!)
    if (primaryTokens.length > 1 && primaryHitsCount > 0) {
      const coverage = primaryHitsCount / primaryTokens.length;
      score *= 0.7 + coverage * 0.9;
    }

    if (score <= 0) continue;

    // Temporal weighting: strongly favor notes within the parsed date range,
    // softly demote out-of-range matches rather than blindly hiding if dates were missing
    let matchedDateRange: boolean | undefined;
    if (effectiveRange) {
      matchedDateRange = noteMatchesDateRange(note, effectiveRange);
      if (matchedDateRange) {
        score = score * 1.85 + 4.0;
      } else {
        score *= 0.25;
      }
    }

    const snippet = findBestSnippetAndTimestamp(
      note,
      allQueryTokens,
      phraseLower,
      fieldDocs[i].bookmarks
    );
    const localExtracted =
      wantsClips || topicFilters.length > 0
        ? extractMatchingTranscriptSlices(note, clipTerms)
        : { slices: [], clips: [] };

    const topicsCovered = extractNoteTopicsCovered(note);
    const clips = localExtracted.clips.length > 0 ? localExtracted.clips : undefined;
    const fieldList = Array.from(matchedFields).slice(0, 3).join(', ');
    const reasonParts: string[] = [];
    if (guestFilters.length > 0) {
      reasonParts.push(`Featured ${guestFilters[0]}`);
    }
    if (clips && clips.length > 0) {
      reasonParts.push(`${clips.length} clip${clips.length === 1 ? '' : 's'} matched`);
    } else if (snippet.matchedIn) {
      reasonParts.push(`Matched in ${snippet.matchedIn}`);
    } else if (fieldList) {
      reasonParts.push(`Matched in ${fieldList}`);
    }
    if (matchedDateRange && effectiveRange?.label) {
      reasonParts.push(effectiveRange.label);
    }

    hits.push({
      note,
      score,
      matchReason: reasonParts.join(' • ') || 'Keyword match',
      matchedQuote: clips?.[0]?.quote || snippet.quote,
      bestTimestampSec:
        clips?.[0]?.startSec !== undefined ? clips[0].startSec : snippet.timestampSec,
      matchedDateRange,
      quoteFromBookmark: !clips?.[0]?.quote && snippet.matchedIn === 'bookmark',
      topicsCovered: topicsCovered.length > 0 ? topicsCovered : undefined,
      clips,
      source: 'local',
    });
  }

  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (b.note.listenedAt || b.note.publishedAt) - (a.note.listenedAt || a.note.publishedAt);
  });

  return hits.slice(0, options?.limit ?? 30);
}

/**
 * Builds compact, privacy-minimized candidate excerpts (capped at `maxCandidates` and
 * `maxExcerptChars` per candidate) plus optional bounded `summary`, `highlights`, and
 * topic-matched `transcriptSlices` (max 8 × 400 chars) for `POST /api/notes/search-rerank`.
 * NEVER sends the user's entire library, full transcripts, or user bookmark text!
 */
export function buildRerankCandidates(
  hits: NoteSearchHit[],
  maxCandidates = MAX_RERANK_CANDIDATES,
  maxExcerptChars = MAX_RERANK_EXCERPT_CHARS,
  sliceTopicTerms?: string[]
): SearchRerankCandidate[] {
  return hits.slice(0, maxCandidates).map((hit) => {
    const n = hit.note;
    const parts: string[] = [];
    // Privacy invariant: NEVER send user bookmark labels/notes to the server!
    if (hit.matchedQuote && !hit.quoteFromBookmark) {
      const tsPrefix =
        hit.bestTimestampSec !== undefined
          ? `[${formatTimestampSec(hit.bestTimestampSec)}] `
          : '';
      parts.push(`Match: ${tsPrefix}${hit.matchedQuote}`);
    }
    if (n.summary) {
      parts.push(`Summary: ${n.summary}`);
    }
    if (n.highlights.length > 0) {
      const topHl = n.highlights
        .slice(0, 4)
        .map((h) => `[${formatTimestampSec(h.timeSec)}] ${h.text}`)
        .join(' | ');
      parts.push(`Highlights: ${topHl}`);
    }
    if (n.booksAndTools.length > 0 || n.peopleAndOrgs.length > 0) {
      parts.push(
        `Mentions: ${[...n.booksAndTools, ...n.peopleAndOrgs].slice(0, 8).join(', ')}`
      );
    }
    const rawExcerpt = parts.join('\n').trim();
    const excerpt =
      rawExcerpt.length > maxExcerptChars
        ? `${rawExcerpt.slice(0, maxExcerptChars - 1)}…`
        : rawExcerpt;

    const boundedSummary = n.summary ? n.summary.slice(0, 400) : undefined;
    const boundedHighlights =
      n.highlights.length > 0
        ? n.highlights.slice(0, 6).map((h) => ({
            timeSec: Math.max(0, Math.floor(h.timeSec)),
            text: h.text.slice(0, 160),
          }))
        : undefined;

    let transcriptSlices: NoteTranscriptSlice[] | undefined;
    if (sliceTopicTerms && sliceTopicTerms.length > 0) {
      const extracted = extractMatchingTranscriptSlices(
        n,
        sliceTopicTerms,
        MAX_RERANK_SLICES_PER_CANDIDATE,
        MAX_RERANK_SLICE_CHARS
      );
      if (extracted.slices.length > 0) {
        transcriptSlices = extracted.slices;
      }
    } else if (hit.clips && hit.clips.length > 0) {
      transcriptSlices = hit.clips.slice(0, MAX_RERANK_SLICES_PER_CANDIDATE).map((c) => ({
        startSec: c.startSec,
        endSec: c.endSec,
        text: c.quote.slice(0, MAX_RERANK_SLICE_CHARS),
      }));
    }

    return {
      episodeKey: n.episodeKey,
      podcastTitle: n.podcastTitle,
      episodeTitle: n.episodeTitle,
      publishedAt: n.publishedAt > 0 ? new Date(n.publishedAt).toISOString() : '',
      ...(n.durationSec > 0 ? { durationSec: Math.round(n.durationSec) } : {}),
      excerpt,
      ...(boundedSummary ? { summary: boundedSummary } : {}),
      ...(boundedHighlights ? { highlights: boundedHighlights } : {}),
      ...(transcriptSlices ? { transcriptSlices } : {}),
    };
  });
}

// ---------------------------------------------------------------------------
// Stateless API Client (Zero-Tracking Bearer Credit Key)
// ---------------------------------------------------------------------------

export function getNotesApiUrl(envOverride?: string): string {
  // Literal access ensures Expo Metro inlines EXPO_PUBLIC_NOTES_API_URL at build time.
  const raw =
    envOverride !== undefined
      ? envOverride
      : typeof process !== 'undefined' && process.env
        ? process.env.EXPO_PUBLIC_NOTES_API_URL
        : undefined;

  const candidate = (raw ?? '').trim();
  if (!candidate) return DEFAULT_NOTES_API_URL;

  try {
    const parsed = new URL(candidate);
    if (parsed.username || parsed.password) return DEFAULT_NOTES_API_URL;
    const isHttps = parsed.protocol === 'https:';
    const isLocalHttp =
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' ||
        parsed.hostname === 'localhost' ||
        parsed.hostname === '10.0.2.2');
    if (!isHttps && !isLocalHttp) return DEFAULT_NOTES_API_URL;
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return DEFAULT_NOTES_API_URL;
  }
}

function normalizePricing(raw: unknown): NotesPricingInfo {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_NOTES_PRICING };
  const o = raw as Record<string, unknown>;
  const num = (v: unknown, fb: number) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fb;
  const microsOrUsd = (usdVal: unknown, microsVal: unknown, fb: number) => {
    if (typeof usdVal === 'number' && Number.isFinite(usdVal) && usdVal >= 0) return usdVal;
    if (typeof microsVal === 'number' && Number.isFinite(microsVal) && microsVal >= 0) {
      return microsVal / MICROS_PER_USD;
    }
    return fb;
  };
  const packsRaw = Array.isArray(o.topupPacksUsd)
    ? o.topupPacksUsd.filter((x): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0)
    : [];
  return {
    ...(typeof o.marginPct === 'number' && Number.isFinite(o.marginPct) && o.marginPct >= 0
      ? { marginPct: o.marginPct }
      : {}),
    ...(typeof o.marginMultiplier === 'number' &&
    Number.isFinite(o.marginMultiplier) &&
    o.marginMultiplier >= 0
      ? { marginMultiplier: o.marginMultiplier }
      : {}),
    estPerHourAudioUsd: microsOrUsd(
      o.estPerHourAudioUsd,
      o.estPerHourAudioMicros,
      DEFAULT_NOTES_PRICING.estPerHourAudioUsd
    ),
    estPerHourWithTranscriptUsd: microsOrUsd(
      o.estPerHourWithTranscriptUsd ?? o.estTranscriptOnlyUsd,
      o.estTranscriptOnlyMicros,
      DEFAULT_NOTES_PRICING.estPerHourWithTranscriptUsd
    ),
    cacheHitUsd: microsOrUsd(
      o.cacheHitUsd ?? o.estCachedPerHourUsd,
      o.cacheHitMicros ?? o.estCachedPerHourMicros,
      DEFAULT_NOTES_PRICING.cacheHitUsd
    ),
    searchUsd: microsOrUsd(
      o.searchUsd,
      o.estSearchMicros,
      DEFAULT_NOTES_PRICING.searchUsd
    ),
    archiveMicrosPerGbMonth: (() => {
      const m = o.archiveMicrosPerGbMonth;
      if (typeof m === 'number' && Number.isFinite(m) && m > 0) return Math.round(m);
      const u = o.archiveUsdPerGbMonth;
      if (typeof u === 'number' && Number.isFinite(u) && u > 0) return Math.round(u * MICROS_PER_USD);
      return DEFAULT_NOTES_PRICING.archiveMicrosPerGbMonth;
    })(),
    archiveUsdPerGbMonth: (() => {
      const u = o.archiveUsdPerGbMonth;
      if (typeof u === 'number' && Number.isFinite(u) && u > 0) return u;
      const m = o.archiveMicrosPerGbMonth;
      if (typeof m === 'number' && Number.isFinite(m) && m > 0) return m / MICROS_PER_USD;
      return DEFAULT_NOTES_PRICING.archiveUsdPerGbMonth;
    })(),
    archiveGraceDays: (() => {
      const g = o.archiveGraceDays;
      return typeof g === 'number' && Number.isFinite(g) && g > 0
        ? Math.round(g)
        : DEFAULT_NOTES_PRICING.archiveGraceDays;
    })(),
    topupPacksUsd: packsRaw.length > 0 ? packsRaw : [...TOPUP_PACK_AMOUNTS_USD],
    minTopupUsd: num(o.minTopupUsd, DEFAULT_NOTES_PRICING.minTopupUsd),
    maxTopupUsd: num(o.maxTopupUsd, DEFAULT_NOTES_PRICING.maxTopupUsd),
  };
}

function normalizeTopupStatus(raw: unknown): TopupInvoiceStatus {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  switch (s) {
    case 'new':
      return 'New';
    case 'processing':
      return 'Processing';
    case 'settled':
    case 'paid':
    case 'complete':
      return 'Settled';
    case 'expired':
      return 'Expired';
    default:
      return 'Invalid';
  }
}

function toStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => {
      if (typeof item === 'string') return item.trim();
      if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        const name = typeof obj.name === 'string' ? obj.name : typeof obj.title === 'string' ? obj.title : '';
        return name.trim();
      }
      return '';
    })
    .filter(Boolean);
}

function normalizeHighlights(raw: unknown): NoteHighlight[] {
  if (!Array.isArray(raw)) return [];
  const out: NoteHighlight[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      out.push({ timeSec: 0, text: item.trim() });
    } else if (item && typeof item === 'object') {
      const o = item as Record<string, unknown>;
      const text = typeof o.text === 'string' ? o.text.trim() : '';
      if (!text) continue;
      const rawSec = Number(o.timeSec ?? o.startSec ?? o.timestampSec ?? 0);
      out.push({
        timeSec: Number.isFinite(rawSec) && rawSec >= 0 ? Math.floor(rawSec) : 0,
        text,
      });
    }
  }
  return out;
}

function normalizeLinks(raw: unknown): NoteLink[] {
  if (!Array.isArray(raw)) return [];
  const out: NoteLink[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && /^https?:\/\//i.test(item.trim())) {
      out.push({ label: item.trim(), url: item.trim() });
    } else if (item && typeof item === 'object') {
      const o = item as Record<string, unknown>;
      const url = typeof o.url === 'string' ? o.url.trim() : '';
      if (!/^https?:\/\//i.test(url)) continue;
      const label =
        typeof o.label === 'string' && o.label.trim()
          ? o.label.trim()
          : typeof o.title === 'string' && o.title.trim()
            ? o.title.trim()
            : url;
      out.push({ label, url });
    }
  }
  return out;
}

function normalizeQuotes(raw: unknown): NoteQuote[] {
  if (!Array.isArray(raw)) return [];
  const out: NoteQuote[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      out.push({ text: item.trim() });
    } else if (item && typeof item === 'object') {
      const o = item as Record<string, unknown>;
      const text =
        typeof o.text === 'string'
          ? o.text.trim()
          : typeof o.quote === 'string'
            ? o.quote.trim()
            : '';
      if (!text) continue;
      const rawSec = o.timeSec ?? o.startSec;
      const parsedSec = typeof rawSec === 'number' && Number.isFinite(rawSec) ? Math.floor(rawSec) : undefined;
      out.push({
        text,
        speaker: typeof o.speaker === 'string' && o.speaker.trim() ? o.speaker.trim() : undefined,
        timeSec: parsedSec !== undefined && parsedSec >= 0 ? parsedSec : undefined,
      });
    }
  }
  return out;
}

function normalizeTranscriptSegments(raw: unknown): NoteTranscriptSegment[] {
  if (!Array.isArray(raw)) return [];
  const out: NoteTranscriptSegment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const text = typeof o.text === 'string' ? o.text.trim() : '';
    if (!text) continue;
    const startSec = Number(o.startSec ?? o.start ?? 0);
    const endSec = Number(o.endSec ?? o.end ?? startSec);
    out.push({
      startSec: Number.isFinite(startSec) && startSec >= 0 ? startSec : 0,
      endSec: Number.isFinite(endSec) && endSec >= 0 ? endSec : Math.max(0, startSec),
      speaker: typeof o.speaker === 'string' && o.speaker.trim() ? o.speaker.trim() : undefined,
      text,
    });
  }
  return out;
}

/**
 * Normalizes, validates, clamps, sorts, and merges overlapping ad/sponsor segments
 * returned by the Notes & Transcripts server (or loaded from SQLite).
 */
export function normalizeAdSegments(
  raw: unknown,
  durationSec?: number,
  defaultSource?: NoteAdSegment['source']
): NoteAdSegment[] {
  if (!Array.isArray(raw)) return [];
  const maxDur =
    typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0
      ? durationSec
      : undefined;

  const valid: NoteAdSegment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const rawStart = Number(o.startSec ?? o.start);
    const rawEnd = Number(o.endSec ?? o.end);
    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) continue;

    let startSec = Math.max(0, Math.round(rawStart));
    let endSec = Math.round(rawEnd);
    if (maxDur !== undefined) {
      if (startSec >= maxDur) continue;
      endSec = Math.min(endSec, Math.round(maxDur));
    }
    const span = endSec - startSec;
    if (span < 5 || span > 600) continue;

    let confidence: number | undefined;
    if (typeof o.confidence === 'number' && Number.isFinite(o.confidence)) {
      confidence = Math.max(0, Math.min(1, Number(o.confidence.toFixed(3))));
      if (confidence < 0.5) continue;
    }

    const rawSponsor = o.sponsor ?? o.advertiser ?? o.brand;
    const sponsor =
      typeof rawSponsor === 'string' && rawSponsor.trim()
        ? rawSponsor.trim().slice(0, 80)
        : undefined;

    const rawSource = o.source;
    const source: NoteAdSegment['source'] =
      rawSource === 'ai' || rawSource === 'chapter' || rawSource === 'transcript'
        ? rawSource
        : defaultSource;

    valid.push({
      startSec,
      endSec,
      ...(sponsor ? { sponsor } : {}),
      ...(confidence !== undefined ? { confidence } : {}),
      ...(source ? { source } : {}),
    });
  }

  if (valid.length === 0) return [];

  valid.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);

  const merged: NoteAdSegment[] = [];
  for (const seg of valid) {
    const prev = merged[merged.length - 1];
    if (prev && seg.startSec <= prev.endSec + 2) {
      const nextEnd = Math.max(prev.endSec, seg.endSec);
      if (nextEnd - prev.startSec <= 600) {
        prev.endSec = nextEnd;
        if (!prev.sponsor && seg.sponsor) prev.sponsor = seg.sponsor;
        if (seg.confidence !== undefined) {
          prev.confidence =
            prev.confidence !== undefined
              ? Math.max(prev.confidence, seg.confidence)
              : seg.confidence;
        }
        if (seg.source === 'ai') prev.source = 'ai';
        continue;
      }
    }
    merged.push({ ...seg });
  }

  return merged.slice(0, 20);
}

/**
 * Parses server ad spans verbatim (without rounding to whole seconds, dropping short/long spans,
 * capping at 20, or merging 1–2 s gaps) so `canonicalTimelineDigest` verification and full-track
 * alignment see the exact spans the server hashed into `dai-track-v1` (Round 1: Astra F7, Neon F1,
 * DeepSeek F1). Clamps to `[0, durationSec]` and sorts by `(startSec, endSec)` to match
 * `canonicalSpans` and `daiTrackReader.validate`.
 */
export function parseRawServerAdSegments(
  raw: unknown,
  durationSec?: number
): NoteAdSegment[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const maxDur =
    typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0
      ? durationSec
      : undefined;
  const out: NoteAdSegment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const rawStart = Number(o.startSec ?? o.start);
    const rawEnd = Number(o.endSec ?? o.end);
    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) continue;
    const startSec = Math.max(0, maxDur !== undefined ? Math.min(rawStart, maxDur) : rawStart);
    const endSec = maxDur !== undefined ? Math.min(rawEnd, maxDur) : rawEnd;
    if (endSec <= startSec) continue;
    const rawSponsor = o.sponsor ?? o.advertiser ?? o.brand;
    const sponsor =
      typeof rawSponsor === 'string' && rawSponsor.trim()
        ? rawSponsor.trim().slice(0, 80)
        : undefined;
    const confidence =
      typeof o.confidence === 'number' && Number.isFinite(o.confidence)
        ? Math.max(0, Math.min(1, Number(o.confidence.toFixed(3))))
        : undefined;
    out.push({
      startSec,
      endSec,
      source: 'ai',
      ...(sponsor ? { sponsor } : {}),
      ...(confidence !== undefined ? { confidence } : {}),
    });
  }
  out.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
  return out;
}

/**
 * Strips any transcript cues that fall inside (midpoint or >50% duration overlap)
 * any validated ad/sponsor segment so ads NEVER appear in served transcripts,
 * Markdown `.md` exports, or note search results.
 */
export function stripAdSegmentsFromTranscript(
  transcript: readonly NoteTranscriptSegment[] | null | undefined,
  adSegments: readonly NoteAdSegment[] | null | undefined
): NoteTranscriptSegment[] {
  if (!Array.isArray(transcript) || transcript.length === 0) return [];
  if (!Array.isArray(adSegments) || adSegments.length === 0) {
    return [...transcript];
  }

  return transcript.filter((seg) => {
    const segStart = Number.isFinite(seg.startSec) ? seg.startSec : 0;
    const segEnd =
      Number.isFinite(seg.endSec) && seg.endSec > segStart ? seg.endSec : segStart;
    const midpoint = (segStart + segEnd) / 2;
    const segDur = segEnd - segStart;

    for (const ad of adSegments) {
      if (
        !Number.isFinite(ad.startSec) ||
        !Number.isFinite(ad.endSec) ||
        ad.endSec <= ad.startSec
      ) {
        continue;
      }
      if (midpoint >= ad.startSec && midpoint <= ad.endSec) {
        return false;
      }
      if (segDur > 0) {
        const overlap = Math.min(segEnd, ad.endSec) - Math.max(segStart, ad.startSec);
        if (overlap > segDur * 0.5) {
          return false;
        }
      }
    }
    return true;
  });
}

function formatProviderLabel(raw: unknown): string | undefined {
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const o = raw as Record<string, unknown>;
    const stt = typeof o.stt === 'string' && o.stt.trim() ? o.stt.trim() : '';
    const llm = typeof o.llm === 'string' && o.llm.trim() ? o.llm.trim() : '';
    if (stt && llm) return `${stt}+${llm}`;
    if (stt) return stt;
    if (llm) return llm;
    if (typeof o.llmModel === 'string' && o.llmModel.trim()) return o.llmModel.trim();
  }
  return undefined;
}

/** A positive, finite number of seconds, else undefined. */
function positiveSecondsOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Normalizes a server note response (supporting both nested `{ note: {...} }` and flat formats).
 */
export function normalizeServerNotePayload(
  raw: Record<string, unknown>,
  fallbackEpisodeKey?: string
): ServerNoteContent {
  const src =
    raw.note && typeof raw.note === 'object' && !Array.isArray(raw.note)
      ? (raw.note as Record<string, unknown>)
      : raw;

  const entities =
    src.entities && typeof src.entities === 'object' && !Array.isArray(src.entities)
      ? (src.entities as Record<string, unknown>)
      : undefined;

  const booksAndTools = toStringArray(
    src.booksAndTools ?? src.books_and_tools ?? entities?.booksAndTools ?? entities?.books
  );
  const peopleAndOrgs = toStringArray(
    src.peopleAndOrgs ?? src.people_and_orgs ?? entities?.peopleAndOrgs ?? entities?.people
  );

  const rawPublished = src.publishedAt;
  let publishedAt: number | undefined;
  if (typeof rawPublished === 'number' && Number.isFinite(rawPublished)) {
    publishedAt = rawPublished > 1e12 ? rawPublished : rawPublished * 1000;
  } else if (typeof rawPublished === 'string' && rawPublished.trim()) {
    const parsed = Date.parse(rawPublished);
    if (Number.isFinite(parsed)) publishedAt = parsed;
  }

  const rawCreated = src.createdAt;
  let createdAt: number | undefined;
  if (typeof rawCreated === 'number' && Number.isFinite(rawCreated)) {
    createdAt = rawCreated > 1e12 ? rawCreated : rawCreated * 1000;
  } else if (typeof rawCreated === 'string' && rawCreated.trim()) {
    const parsed = Date.parse(rawCreated);
    if (Number.isFinite(parsed)) createdAt = parsed;
  }

  const costMicrosRaw = raw.costMicros ?? src.costMicros;
  const balanceMicrosRaw = raw.balanceMicros ?? src.balanceMicros;
  const balanceUsdRaw = raw.balanceUsd ?? src.balanceUsd;

  const durationSec =
    typeof src.durationSec === 'number' && Number.isFinite(src.durationSec)
      ? src.durationSec
      : undefined;
  const measuredDurationSec = positiveSecondsOrUndefined(src.measuredDurationSec);
  // The server's own lengths bound its ad times: the measured cut, else its reported length.
  const serverBoundSec = measuredDurationSec ?? durationSec;

  const adSegments = normalizeAdSegments(
    src.adSegments ?? src.ad_segments,
    serverBoundSec,
    'ai'
  );
  const rawPossibleAdSegments =
    src.possibleAdSegments ?? src.possible_ad_segments;
  const possibleAdSegments =
    rawPossibleAdSegments !== undefined
      ? normalizeAdSegments(rawPossibleAdSegments, serverBoundSec, 'ai')
      : undefined;
  const cleanTranscript = stripAdSegmentsFromTranscript(
    normalizeTranscriptSegments(src.transcript),
    adSegments
  );

  return {
    episodeKey:
      typeof src.episodeKey === 'string' && src.episodeKey.trim()
        ? src.episodeKey.trim()
        : fallbackEpisodeKey ?? '',
    podcastTitle: typeof src.podcastTitle === 'string' ? src.podcastTitle : undefined,
    episodeTitle: typeof src.episodeTitle === 'string' ? src.episodeTitle : undefined,
    publishedAt,
    durationSec,
    ...(measuredDurationSec !== undefined ? { measuredDurationSec } : {}),
    summary: typeof src.summary === 'string' ? src.summary.trim() : '',
    highlights: normalizeHighlights(src.highlights),
    booksAndTools,
    peopleAndOrgs,
    links: normalizeLinks(src.links),
    figuresAndQuotes: normalizeQuotes(src.figuresAndQuotes ?? src.quotes),
    tags: toStringArray(src.tags),
    transcript: cleanTranscript,
    adSegments,
    ...(possibleAdSegments !== undefined ? { possibleAdSegments } : {}),
    notesMarkdown:
      typeof src.notesMarkdown === 'string'
        ? src.notesMarkdown
        : typeof src.markdown === 'string'
          ? src.markdown
          : '',
    provider: formatProviderLabel(src.provider ?? raw.provider),
    createdAt,
    costMicros:
      typeof costMicrosRaw === 'number' && Number.isFinite(costMicrosRaw)
        ? Math.max(0, Math.round(costMicrosRaw))
        : undefined,
    balanceMicros:
      typeof balanceMicrosRaw === 'number' && Number.isFinite(balanceMicrosRaw)
        ? Math.max(0, Math.round(balanceMicrosRaw))
        : undefined,
    balanceUsd:
      typeof balanceUsdRaw === 'number' && Number.isFinite(balanceUsdRaw)
        ? Math.max(0, balanceUsdRaw)
        : undefined,
    cachedHit: Boolean(raw.cached ?? src.cached ?? raw.cachedHit ?? src.cachedHit),
  };
}

function createAbortError(): Error {
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

async function fetchNotesJson(
  url: string,
  init: {
    method?: string;
    body?: string;
    headers?: Record<string, string>;
    creditKey?: string | null;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
  fetchImpl?: NotesFetchLike
): Promise<{
  ok: boolean;
  status: number;
  json: Record<string, unknown> | null;
  retryAfterSec?: number;
}> {
  if (init.signal?.aborted) {
    throw createAbortError();
  }
  const fn: NotesFetchLike = fetchImpl ?? (globalThis.fetch as unknown as NotesFetchLike);
  if (typeof fn !== 'function') {
    throw new NotesApiError('NETWORK', 'Network fetch is unavailable.');
  }

  const controller = new AbortController();
  const onCallerAbort = () => controller.abort();
  init.signal?.addEventListener('abort', onCallerAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), init.timeoutMs ?? NOTES_FETCH_TIMEOUT_MS);

  try {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.creditKey ? { Authorization: `Bearer ${init.creditKey}` } : {}),
      ...(init.headers ?? {}),
    };

    const res = await fn(url, {
      method: init.method ?? 'GET',
      headers,
      body: init.body,
      signal: controller.signal,
    });
    if (init.signal?.aborted) {
      throw createAbortError();
    }

    const text = await res.text();
    if (init.signal?.aborted) {
      throw createAbortError();
    }
    let json: Record<string, unknown> | null = null;
    if (text.trim()) {
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          json = parsed as Record<string, unknown>;
        }
      } catch {
        json = null;
      }
    }

    const retryHeader = res.headers?.get('retry-after');
    const retryAfterSec = retryHeader ? Number(retryHeader) : undefined;

    return {
      ok: res.ok,
      status: res.status,
      json,
      retryAfterSec:
        retryAfterSec && Number.isFinite(retryAfterSec) ? retryAfterSec : undefined,
    };
  } catch (err) {
    if (init.signal?.aborted) throw createAbortError();
    if (err instanceof NotesApiError) throw err;
    const isAbort =
      err instanceof Error &&
      (err.name === 'AbortError' || err.message.toLowerCase().includes('abort'));
    throw new NotesApiError(
      'NETWORK',
      isAbort
        ? 'The request timed out. Check your connection and try again.'
        : "Couldn't connect right now. Your existing notes remain available offline."
    );
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener('abort', onCallerAbort);
  }
}

// Host and model names change with server config, so their generic words are hidden too.
const TECHNICAL_MESSAGE_RE =
  /margin|whisper|deepseek|deepinfra|fireworks|\bllm\b|\bstt\b|language model|speech-to-text|provider|\bmodel\b|https?:|btcpay|bolt11|pine_|linode|\bs3\b|bucket|\bcache|stack|undefined|exception|ECONN|ETIMEDOUT|^[A-Z0-9_]{4,}$|[{}<>]/i;

function isPlainFriendlyMessage(msg: string): boolean {
  if (!msg || msg.length > 160) return false;
  return !TECHNICAL_MESSAGE_RE.test(msg);
}

function throwForNotesError(
  status: number,
  json: Record<string, unknown> | null,
  fallbackMsg: string,
  retryAfterSec?: number
): never {
  const rawServerMsg =
    typeof json?.message === 'string' && json.message.trim()
      ? json.message.trim()
      : typeof json?.error === 'string' && json.error.trim()
        ? json.error.trim()
        : '';
  // Never surface raw server codes or technical wording to people.
  const serverMsg = isPlainFriendlyMessage(rawServerMsg) ? rawServerMsg : fallbackMsg;

  const balanceMicros =
    typeof json?.balanceMicros === 'number' && Number.isFinite(json.balanceMicros)
      ? Math.max(0, Math.round(json.balanceMicros))
      : undefined;
  const requiredMicros =
    typeof json?.requiredMicros === 'number' && Number.isFinite(json.requiredMicros)
      ? Math.max(0, Math.round(json.requiredMicros))
      : undefined;

  if (status === 402 || json?.error === 'INSUFFICIENT_CREDITS') {
    throw new NotesApiError(
      'INSUFFICIENT_CREDITS',
      'Add credits to continue.',
      { statusCode: status, balanceMicros: balanceMicros ?? 0, requiredMicros }
    );
  }
  if (status === 401 || status === 403) {
    throw new NotesApiError(
      'UNAUTHORIZED',
      "That recovery key wasn't recognized.",
      { statusCode: status }
    );
  }
  const errCodeUpper =
    typeof json?.error === 'string' ? json.error.trim().toUpperCase() : '';
  const isNotConfigured503 =
    status === 503 &&
    (json?.configured === false ||
      json?.btcpayConfigured === false ||
      errCodeUpper === 'NOT_CONFIGURED' ||
      errCodeUpper.endsWith('_NOT_CONFIGURED'));
  if (
    status === 501 ||
    isNotConfigured503 ||
    json?.configured === false ||
    json?.btcpayConfigured === false
  ) {
    throw new NotesApiError('NOT_CONFIGURED', 'Top-ups are almost ready.', {
      statusCode: status,
    });
  }
  if (status === 429) {
    throw new NotesApiError('RATE_LIMITED', 'Too many requests — please try again in a moment.', {
      statusCode: status,
      retryAfterSec,
    });
  }
  const serverCode = errCodeUpper || undefined;
  if (status === 404) {
    throw new NotesApiError('NOT_FOUND', serverMsg, { statusCode: status, serverCode });
  }
  if (status === 400) {
    throw new NotesApiError('INVALID_INPUT', serverMsg, { statusCode: status, serverCode });
  }
  throw new NotesApiError('SERVER_ERROR', serverMsg, {
    statusCode: status,
    retryAfterSec,
    serverCode,
  });
}

/**
 * Whether top-ups can be paid. `ready` only reports transcription readiness, so it is
 * the last fallback for older servers that send neither `configured` nor `btcpayConfigured`.
 */
function isTopupConfigured(health: Record<string, unknown>): boolean {
  if (health.configured !== undefined) return Boolean(health.configured);
  if (health.btcpayConfigured !== undefined) return Boolean(health.btcpayConfigured);
  if (health.ready !== undefined) return Boolean(health.ready);
  return Boolean(health.ok);
}

export async function checkNotesHealthApi(
  apiBaseUrl?: string,
  fetchImpl?: NotesFetchLike
): Promise<NotesHealthInfo> {
  const base = getNotesApiUrl(apiBaseUrl);
  const res = await fetchNotesJson(`${base}/health`, { method: 'GET' }, fetchImpl);
  if (!res.ok || !res.json) {
    throwForNotesError(
      res.status,
      res.json,
      "Couldn't check status right now.",
      res.retryAfterSec
    );
  }
  return {
    ok: Boolean(res.json.ok),
    configured: isTopupConfigured(res.json),
    btcpayConfigured: Boolean(res.json.btcpayConfigured ?? res.json.configured),
    btcpayUrl: typeof res.json.btcpayUrl === 'string' ? res.json.btcpayUrl : null,
    sttProviders: toStringArray(res.json.sttProviders),
    llmProviders: toStringArray(res.json.llmProviders),
    pricing: normalizePricing(res.json.pricing),
  };
}

export async function createNotesWalletApi(
  apiBaseUrl?: string,
  fetchImpl?: NotesFetchLike
): Promise<NotesWalletState> {
  const base = getNotesApiUrl(apiBaseUrl);
  const res = await fetchNotesJson(
    `${base}/wallet/create`,
    { method: 'POST', body: '{}' },
    fetchImpl
  );
  if (!res.ok || !res.json) {
    throwForNotesError(
      res.status,
      res.json,
      "Couldn't set up your credits just now. Please try again.",
      res.retryAfterSec
    );
  }
  const key = normalizeCreditKey(
    (res.json.creditKey ?? res.json.apiKey ?? res.json.walletKey) as string | undefined
  );
  if (!key) {
    throw new NotesApiError(
      'SERVER_ERROR',
"Couldn't set up your credits just now. Please try again."
    );
  }
  const balanceMicros =
    typeof res.json.balanceMicros === 'number' && Number.isFinite(res.json.balanceMicros)
      ? Math.max(0, Math.round(res.json.balanceMicros))
      : 0;
  const balanceUsd =
    typeof res.json.balanceUsd === 'number' && Number.isFinite(res.json.balanceUsd)
      ? Math.max(0, res.json.balanceUsd)
      : microsToUsd(balanceMicros);

  return {
    creditKey: key,
    balanceMicros,
    balanceUsd,
    pricing: normalizePricing(res.json.pricing),
    lastSyncedAt: Date.now(),
  };
}

export async function getNotesWalletBalanceApi(
  creditKey: string,
  apiBaseUrl?: string,
  fetchImpl?: NotesFetchLike
): Promise<NotesWalletState> {
  const validKey = normalizeCreditKey(creditKey);
  if (!validKey) {
    throw new NotesApiError('INVALID_INPUT', 'That recovery key is not valid.');
  }
  const base = getNotesApiUrl(apiBaseUrl);
  const res = await fetchNotesJson(
    `${base}/wallet/balance`,
    { method: 'GET', creditKey: validKey },
    fetchImpl
  );
  if (!res.ok || !res.json) {
    throwForNotesError(
      res.status,
      res.json,
      "Couldn't refresh your balance right now.",
      res.retryAfterSec
    );
  }
  const balanceMicros =
    typeof res.json.balanceMicros === 'number' && Number.isFinite(res.json.balanceMicros)
      ? Math.max(0, Math.round(res.json.balanceMicros))
      : 0;
  const balanceUsd =
    typeof res.json.balanceUsd === 'number' && Number.isFinite(res.json.balanceUsd)
      ? Math.max(0, res.json.balanceUsd)
      : microsToUsd(balanceMicros);

  return {
    creditKey: validKey,
    balanceMicros,
    balanceUsd,
    pricing: normalizePricing(res.json.pricing),
    lastSyncedAt: Date.now(),
  };
}

function positiveOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Top-up limits from server pricing; the built-in limits apply when missing or invalid. */
export function resolveTopupBounds(
  pricing?: { minTopupUsd?: number; maxTopupUsd?: number } | null
): { minUsd: number; maxUsd: number } {
  const minUsd = positiveOr(pricing?.minTopupUsd, MIN_TOPUP_USD);
  const maxUsd = positiveOr(pricing?.maxTopupUsd, MAX_TOPUP_USD);
  return maxUsd >= minUsd
    ? { minUsd, maxUsd }
    : { minUsd: MIN_TOPUP_USD, maxUsd: MAX_TOPUP_USD };
}

export async function createTopupInvoiceApi(params: {
  creditKey?: string | null;
  amountUsd: number;
  /** Server pricing limits (`wallet.pricing`); omitted fields use the built-in limits. */
  pricing?: { minTopupUsd?: number; maxTopupUsd?: number } | null;
  apiBaseUrl?: string;
  fetchImpl?: NotesFetchLike;
}): Promise<TopupInvoice> {
  const amountUsd = Math.round(params.amountUsd * 100) / 100;
  const { minUsd, maxUsd } = resolveTopupBounds(params.pricing);
  if (!Number.isFinite(amountUsd) || amountUsd < minUsd || amountUsd > maxUsd) {
    throw new NotesApiError(
      'INVALID_INPUT',
      `Top-up amount must be between ${formatTopupLimitUsd(minUsd)} and ${formatTopupLimitUsd(maxUsd)}.`
    );
  }
  const validKey = params.creditKey ? normalizeCreditKey(params.creditKey) : null;
  const base = getNotesApiUrl(params.apiBaseUrl);
  const res = await fetchNotesJson(
    `${base}/topup/invoice`,
    {
      method: 'POST',
      creditKey: validKey,
      body: JSON.stringify({ amountUsd }),
    },
    params.fetchImpl
  );
  if (!res.ok || !res.json) {
    throwForNotesError(
      res.status,
      res.json,
      "Couldn't get a Lightning quote. Please try again.",
      res.retryAfterSec
    );
  }

  const obj = res.json;
  const invoiceId = typeof obj.invoiceId === 'string' ? obj.invoiceId.trim() : '';
  const rawBolt11 =
    typeof obj.bolt11 === 'string' ? obj.bolt11.trim().replace(/^lightning:/i, '') : '';
  if (!INVOICE_ID_RE.test(invoiceId) || !BOLT11_RE.test(rawBolt11)) {
    throw new NotesApiError(
      'SERVER_ERROR',
"Couldn't read the Lightning quote. Please try again."
    );
  }

  const amountSats = Math.round(Number(obj.amountSats) || 0);
  const resolvedUsd =
    typeof obj.amountUsd === 'number' && Number.isFinite(obj.amountUsd) && obj.amountUsd > 0
      ? obj.amountUsd
      : amountUsd;

  let expiresAtMs: number;
  if (typeof obj.expiresAtMs === 'number' && Number.isFinite(obj.expiresAtMs)) {
    expiresAtMs = Math.trunc(obj.expiresAtMs);
  } else if (typeof obj.expiresAt === 'string' && obj.expiresAt.trim()) {
    const parsed = Date.parse(obj.expiresAt);
    expiresAtMs = Number.isFinite(parsed) ? parsed : Date.now() + 15 * 60_000;
  } else {
    expiresAtMs = Date.now() + 15 * 60_000;
  }

  let checkoutLink: string | null = null;
  if (typeof obj.checkoutLink === 'string' && obj.checkoutLink.trim()) {
    try {
      const u = new URL(obj.checkoutLink.trim());
      if (u.protocol === 'https:') checkoutLink = u.toString();
    } catch {
      checkoutLink = null;
    }
  }

  const returnedKey = normalizeCreditKey(
    (obj.creditKey ?? obj.apiKey) as string | undefined
  );

  return {
    invoiceId,
    bolt11: rawBolt11,
    amountSats,
    amountUsd: resolvedUsd,
    expiresAt: new Date(expiresAtMs).toISOString(),
    expiresAtMs,
    checkoutLink,
    creditKey: returnedKey ?? undefined,
  };
}

export async function pollTopupInvoiceStatusApi(params: {
  invoiceId: string;
  creditKey?: string | null;
  apiBaseUrl?: string;
  fetchImpl?: NotesFetchLike;
}): Promise<TopupStatusResult> {
  if (!INVOICE_ID_RE.test(params.invoiceId)) {
    throw new NotesApiError('INVALID_INPUT', 'Invalid invoice ID.');
  }
  const base = getNotesApiUrl(params.apiBaseUrl);
  const res = await fetchNotesJson(
    `${base}/topup/status/${encodeURIComponent(params.invoiceId)}`,
    { method: 'GET', creditKey: params.creditKey ?? undefined },
    params.fetchImpl
  );
  if (!res.ok) {
    if (res.status === 404) {
      return {
        status: 'Invalid',
        settled: false,
        credited: false,
        error: typeof res.json?.error === 'string' ? res.json.error : 'Invoice not found.',
      };
    }
    throwForNotesError(
      res.status,
      res.json,
      'Could not check Lightning top-up status.',
      res.retryAfterSec
    );
  }

  const j = res.json ?? {};
  const status = normalizeTopupStatus(j.status);
  const settled = Boolean(j.settled ?? status === 'Settled');
  const credited = Boolean(j.credited ?? settled);
  const balanceMicros =
    typeof j.balanceMicros === 'number' && Number.isFinite(j.balanceMicros)
      ? Math.max(0, Math.round(j.balanceMicros))
      : undefined;
  const balanceUsd =
    typeof j.balanceUsd === 'number' && Number.isFinite(j.balanceUsd)
      ? Math.max(0, j.balanceUsd)
      : balanceMicros !== undefined
        ? microsToUsd(balanceMicros)
        : undefined;

  return {
    status,
    settled,
    credited,
    amountUsd: typeof j.amountUsd === 'number' ? j.amountUsd : undefined,
    amountSats: typeof j.amountSats === 'number' ? j.amountSats : undefined,
    creditedMicros:
      typeof j.creditedMicros === 'number'
        ? j.creditedMicros
        : typeof j.amountMicros === 'number'
          ? j.amountMicros
          : undefined,
    balanceMicros,
    balanceUsd,
    creditKey:
      normalizeCreditKey((j.creditKey ?? j.apiKey) as string | undefined) ?? undefined,
    error: typeof j.error === 'string' ? j.error : undefined,
  };
}

export async function exchangeIapTopupApi(params: {
  creditKey?: string | null;
  platform: 'ios' | 'android';
  productId: string;
  receipt: string;
  amountUsd: number;
  apiBaseUrl?: string;
  fetchImpl?: NotesFetchLike;
}): Promise<{
  creditKey?: string;
  balanceMicros: number;
  balanceUsd: number;
  creditedMicros?: number;
}> {
  const base = getNotesApiUrl(params.apiBaseUrl);
  const res = await fetchNotesJson(
    `${base}/topup/iap`,
    {
      method: 'POST',
      creditKey: params.creditKey ?? undefined,
      body: JSON.stringify({
        platform: params.platform,
        productId: params.productId,
        receipt: params.receipt,
        amountUsd: params.amountUsd,
      }),
    },
    params.fetchImpl
  );
  if (!res.ok || !res.json) {
    throwForNotesError(
      res.status,
      res.json,
      'Could not verify store credit top-up right now.',
      res.retryAfterSec
    );
  }
  const balanceMicros =
    typeof res.json.balanceMicros === 'number' && Number.isFinite(res.json.balanceMicros)
      ? Math.max(0, Math.round(res.json.balanceMicros))
      : 0;
  return {
    creditKey:
      normalizeCreditKey((res.json.creditKey ?? res.json.apiKey) as string | undefined) ??
      undefined,
    balanceMicros,
    balanceUsd:
      typeof res.json.balanceUsd === 'number'
        ? res.json.balanceUsd
        : microsToUsd(balanceMicros),
    creditedMicros:
      typeof res.json.creditedMicros === 'number'
        ? res.json.creditedMicros
        : typeof res.json.amountMicros === 'number'
          ? res.json.amountMicros
          : undefined,
  };
}

/**
 * Episodes per `/estimate-backfill` request with a credit key: the server's
 * `MAX_BACKFILL_EPISODES` (notes-server/server.mjs). The server allows 60 quote requests a
 * minute, so smaller batches would leave a long pending list without a quote.
 */
export const BACKFILL_ESTIMATE_KEYED_BATCH_SIZE = 100;

/**
 * Episodes per request without a credit key: the server's `MAX_ANONYMOUS_BACKFILL_EPISODES`.
 * The server also quotes a key whose idle, never-funded wallet it dropped at this size only.
 */
export const BACKFILL_ESTIMATE_ANONYMOUS_BATCH_SIZE = 10;

interface BackfillEstimateParams {
  episodes: BackfillEpisodeInput[];
  creditKey?: string | null;
  apiBaseUrl?: string;
  fetchImpl?: NotesFetchLike;
}

/**
 * Stateless backfill cost calculator (`POST /api/notes/estimate-backfill`):
 * Checks which missed episodes are already instant global cache hits vs require fresh
 * speech-to-text + language-model notes, returning the exact 50%-margin charge before billing.
 * Asked in the largest batches the server quotes for the request, one after another, and summed.
 * A batch larger than the server quotes without a key that it refuses (`400`) is asked again in
 * batches it takes, and so is the rest of the list: the key's wallet may have been dropped, and
 * asking 100 again for every slice would only spend the 60 requests a minute. Any other error stands.
 */
export async function estimateBackfillApi(params: BackfillEstimateParams): Promise<BackfillEstimateResult> {
  let size = params.creditKey ? BACKFILL_ESTIMATE_KEYED_BATCH_SIZE : BACKFILL_ESTIMATE_ANONYMOUS_BATCH_SIZE;
  const batches: BackfillEstimateResult[] = [];
  let start = 0;
  while (start < params.episodes.length) {
    const episodes = params.episodes.slice(start, start + size);
    try {
      batches.push(await estimateBackfillBatchApi({ ...params, episodes }));
      start += episodes.length;
    } catch (err) {
      if (!isRefusedAsTooLarge(err, episodes.length)) throw err;
      size = BACKFILL_ESTIMATE_ANONYMOUS_BATCH_SIZE;
    }
  }
  return sumBackfillEstimates(batches);
}

/** The server refused a batch it may quote only at the size it quotes without a key. */
function isRefusedAsTooLarge(err: unknown, batchSize: number): boolean {
  const mayBeTooLarge = batchSize > BACKFILL_ESTIMATE_ANONYMOUS_BATCH_SIZE;
  return mayBeTooLarge && err instanceof NotesApiError && err.code === 'INVALID_INPUT';
}

function sumBackfillEstimates(batches: readonly BackfillEstimateResult[]): BackfillEstimateResult {
  const totalEstimatedMicros = batches.reduce((sum, batch) => sum + batch.totalEstimatedMicros, 0);
  return {
    totalEstimatedMicros,
    totalEstimatedUsd: microsToUsd(totalEstimatedMicros),
    cachedCount: batches.reduce((sum, batch) => sum + batch.cachedCount, 0),
    freshCount: batches.reduce((sum, batch) => sum + batch.freshCount, 0),
    source: 'server',
    perEpisode: batches.flatMap((batch) => batch.perEpisode),
  };
}

/** One `/estimate-backfill` request, for at most as many episodes as the server quotes for it. */
async function estimateBackfillBatchApi(params: BackfillEstimateParams): Promise<BackfillEstimateResult> {
  const base = getNotesApiUrl(params.apiBaseUrl);
  const res = await fetchNotesJson(
    `${base}/estimate-backfill`,
    {
      method: 'POST',
      creditKey: params.creditKey ?? undefined,
      body: JSON.stringify({
        episodes: params.episodes.map((ep) => ({
          episodeKey: ep.episodeKey,
          durationSec: Math.max(0, Math.round(ep.durationSec || 0)),
          ...(ep.hasTranscriptUrl ? { hasTranscriptUrl: true } : {}),
        })),
      }),
    },
    params.fetchImpl
  );
  if (!res.ok || !res.json) {
    throwForNotesError(
      res.status,
      res.json,
      'Could not calculate backfill estimate from server.',
      res.retryAfterSec
    );
  }

  const j = res.json;
  const rawPerEp = Array.isArray(j.perEpisode) ? j.perEpisode : [];
  const perEpisode: BackfillPerEpisodeEstimate[] = rawPerEp
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => ({
      episodeKey: String(item.episodeKey ?? ''),
      cached: Boolean(item.cached),
      estimatedMicros: Math.max(0, Math.round(Number(item.estimatedMicros) || 0)),
    }))
    .filter((item) => Boolean(item.episodeKey));

  const totalEstimatedMicros =
    typeof j.totalEstimatedMicros === 'number' && Number.isFinite(j.totalEstimatedMicros)
      ? Math.max(0, Math.round(j.totalEstimatedMicros))
      : perEpisode.reduce((sum, item) => sum + item.estimatedMicros, 0);

  const cachedCount =
    typeof j.cachedCount === 'number'
      ? j.cachedCount
      : perEpisode.filter((p) => p.cached).length;
  const freshCount =
    typeof j.freshCount === 'number'
      ? j.freshCount
      : perEpisode.filter((p) => !p.cached).length;

  return {
    totalEstimatedMicros,
    totalEstimatedUsd:
      typeof j.totalEstimatedUsd === 'number' && Number.isFinite(j.totalEstimatedUsd)
        ? j.totalEstimatedUsd
        : microsToUsd(totalEstimatedMicros),
    cachedCount,
    freshCount,
    source: 'server',
    perEpisode,
  };
}

/**
 * Free, unauthenticated lookup against the global hashed ad-timestamps database
 * (`POST /api/notes/ad-timestamps/lookup`). Checks exact `audioHash` first (DAI-accurate),
 * then falls back to `episodeKey`. Sends ZERO PII or user/wallet identifiers.
 */
export async function lookupAdTimestampsApi(params: {
  audioHash?: string;
  episodeKey?: string;
  /** Asks for the server cut's anchors with an episode's final (a downloaded file may use them). */
  includeAnchors?: boolean;
  /** Asks for the full-track descriptor with an episode's final (downloaded public files only). */
  includeTrack?: boolean;
  /** Asks for the Tier B ad-library descriptor with an episode's final (downloaded public files only). */
  includeAdLibrary?: boolean;
  apiBaseUrl?: string;
  fetchImpl?: NotesFetchLike;
}): Promise<AdTimestampsLookupResult> {
  const validAudioHash = isValidAudioHash(params.audioHash) ? params.audioHash : undefined;
  const validEpisodeKey = isValidEpisodeKey(params.episodeKey) ? params.episodeKey : undefined;
  if (!validAudioHash && !validEpisodeKey) {
    return { hit: false, adSegments: [] };
  }

  const base = getNotesApiUrl(params.apiBaseUrl);
  const res = await fetchNotesJson(
    `${base}/ad-timestamps/lookup`,
    {
      method: 'POST',
      body: JSON.stringify({
        ...(validAudioHash ? { audioHash: validAudioHash } : {}),
        // This build keeps a free job's first minutes in memory only, so it takes them.
        ...(validEpisodeKey ? { episodeKey: validEpisodeKey, acceptsPartial: true } : {}),
        ...(validEpisodeKey && params.includeAnchors ? { includeAnchors: true } : {}),
        ...(validEpisodeKey && params.includeTrack ? { includeTrack: true } : {}),
        ...(validEpisodeKey && params.includeAdLibrary ? { includeAdLibrary: true } : {}),
      }),
    },
    params.fetchImpl
  );

  if (res.status === 404) {
    return { hit: false, adSegments: [] };
  }
  if (!res.ok || !res.json) {
    throwForNotesError(
      res.status,
      res.json,
      'Could not look up ad timestamps.',
      res.retryAfterSec
    );
  }

  const j = res.json;
  // The length the server measured on the cut these times came from bounds them; the feed's
  // length may be shorter, and the playing file's own bound applies at playback.
  const durationSec = positiveSecondsOrUndefined(j.durationSec ?? j.duration_sec);
  const adSegments = normalizeAdSegments(j.adSegments ?? j.ad_segments, durationSec, 'ai');
  const rawPossibleAdSegments =
    j.possibleAdSegments ?? j.possible_ad_segments;
  const possibleAdSegments =
    rawPossibleAdSegments !== undefined
      ? normalizeAdSegments(rawPossibleAdSegments, durationSec, 'ai')
      : undefined;
  const matchType =
    j.matchType === 'audioHash' || j.matchType === 'episodeKey' ? j.matchType : undefined;
  const updatedAt =
    typeof j.updatedAt === 'number' && Number.isFinite(j.updatedAt)
      ? j.updatedAt
      : typeof j.updatedAt === 'string' && j.updatedAt.trim()
        ? Date.parse(j.updatedAt) || undefined
        : undefined;

  // Anchors, full-track descriptors, and ad-library descriptors belong to the episode's final
  // alone: never to a partial or an exact (audio-hash) match.
  const isEpisodeFinal = Boolean(j.hit) && matchType === 'episodeKey' && j.partial !== true;
  const daiAnchors = params.includeAnchors && isEpisodeFinal ? parseDaiAnchors(j.daiAnchors) : null;
  const daiTrack = params.includeTrack && isEpisodeFinal ? parseDaiTrackDescriptor(j.daiTrack) : null;
  const adLibrary = params.includeAdLibrary && isEpisodeFinal ? parseDaiAdLibraryDescriptor(j.adLibrary) : null;
  const rawServerAdSegments = daiTrack
    ? parseRawServerAdSegments(j.adSegments ?? j.ad_segments, durationSec)
    : undefined;
  const rawServerPossibleAdSegments = daiTrack
    ? parseRawServerAdSegments(rawPossibleAdSegments, durationSec)
    : undefined;

  return {
    hit: Boolean(j.hit),
    matchType,
    adSegments,
    ...(possibleAdSegments !== undefined ? { possibleAdSegments } : {}),
    ...(durationSec !== undefined ? { durationSec } : {}),
    updatedAt,
    ...(j.partial === true ? { partial: true } : {}),
    ...adJobStatus(j, res.retryAfterSec),
    ...(daiAnchors ? { daiAnchors } : {}),
    ...(daiTrack ? { daiTrack, rawServerAdSegments, rawServerPossibleAdSegments } : {}),
    ...(adLibrary ? { adLibrary } : {}),
  };
}

const AD_TIMES_UNAVAILABLE_REASONS: ReadonlySet<string> = new Set(['capped', 'failed', 'too_long', 'unverified']);

function unavailableReason(raw: unknown): AdTimesUnavailableReason {
  return typeof raw === 'string' && AD_TIMES_UNAVAILABLE_REASONS.has(raw) ? (raw as AdTimesUnavailableReason) : 'unknown';
}

/** The free job's status a lookup carries: pending, or unavailable with its reason; the server's wait either way. */
function adJobStatus(
  j: Record<string, unknown>,
  retryAfterHeaderSec?: number
): Pick<AdTimestampsLookupResult, 'pending' | 'unavailable' | 'unavailableReason' | 'retryAfterSec'> {
  const retryAfterSec = positiveSecondsOrUndefined(j.retryAfterSec) ?? retryAfterHeaderSec;
  const wait = retryAfterSec !== undefined ? { retryAfterSec } : {};
  if (j.status === 'unavailable') return { unavailable: true, unavailableReason: unavailableReason(j.reason), ...wait };
  if (j.status === 'pending') return { pending: true, ...wait };
  return {};
}

/** Ad times in a request answer, bounded by the length the server measured, as a lookup's are. */
function adTimesFound(j: Record<string, unknown>): AdTimesFound {
  const durationSec = positiveSecondsOrUndefined(j.durationSec ?? j.duration_sec);
  return {
    adSegments: normalizeAdSegments(j.adSegments ?? j.ad_segments, durationSec, 'ai'),
    possibleAdSegments: normalizeAdSegments(j.possibleAdSegments ?? j.possible_ad_segments, durationSec, 'ai'),
    ...(durationSec !== undefined ? { durationSec } : {}),
  };
}

/**
 * Reads a `/ad-timestamps/request` answer: `ready`, `pending` (a 202, with the first minutes'
 * ads once found) or `unavailable`. Null for anything else, which the caller treats as an error.
 */
export function parseAdTimesRequestAnswer(
  httpStatus: number,
  j: Record<string, unknown> | null,
  retryAfterHeaderSec?: number
): AdTimesRequestAnswer | null {
  if (!j) return null;
  const retryAfterSec = positiveSecondsOrUndefined(j.retryAfterSec) ?? retryAfterHeaderSec;
  const wait = retryAfterSec !== undefined ? { retryAfterSec } : {};
  if (j.status === 'ready') return { status: 'ready', ...adTimesFound(j) };
  // Before the 202 and any ads it carries: no job will run now, whatever else came with it.
  if (j.status === 'unavailable') return { status: 'unavailable', reason: unavailableReason(j.reason), ...wait };
  if (j.status === 'pending' || httpStatus === 202) {
    return { status: 'pending', partial: j.partial === true, ...adTimesFound(j), ...wait };
  }
  return null;
}

/**
 * Asks the server to find a public episode's ads (`POST /ad-timestamps/request`). Free and
 * unauthenticated: no credit key, no listener data, only the episode's public identity.
 */
export async function requestAdTimestampsApi(params: {
  payload: AdTimesRequestPayload;
  apiBaseUrl?: string;
  fetchImpl?: NotesFetchLike;
}): Promise<AdTimesRequestAnswer> {
  const base = getNotesApiUrl(params.apiBaseUrl);
  const res = await fetchNotesJson(
    `${base}/ad-timestamps/request`,
    { method: 'POST', body: JSON.stringify(params.payload) },
    params.fetchImpl
  );
  const answer = res.ok ? parseAdTimesRequestAnswer(res.status, res.json, res.retryAfterSec) : null;
  if (!answer) {
    throwForNotesError(res.status, res.json, 'Could not ask for ad times.', res.retryAfterSec);
  }
  return answer;
}

export async function lookupEpisodeNoteApi(params: {
  episodeKey: string;
  creditKey: string;
  apiBaseUrl?: string;
  fetchImpl?: NotesFetchLike;
}): Promise<LookupNoteResponse> {
  if (!isValidEpisodeKey(params.episodeKey)) {
    throw new NotesApiError('INVALID_INPUT', 'Invalid episodeKey.');
  }
  const base = getNotesApiUrl(params.apiBaseUrl);
  const res = await fetchNotesJson(
    `${base}/lookup`,
    {
      method: 'POST',
      creditKey: params.creditKey,
      body: JSON.stringify({ episodeKey: params.episodeKey }),
    },
    params.fetchImpl
  );

  if (res.status === 404 || res.json?.status === 'miss' || res.json?.status === 'not_found') {
    return { status: 'miss', episodeKey: params.episodeKey };
  }
  if (!res.ok || !res.json) {
    throwForNotesError(
      res.status,
      res.json,
      'Could not look up episode note.',
      res.retryAfterSec
    );
  }

  const st = String(res.json.status ?? '').toLowerCase();
  if (st === 'queued' || st === 'processing') {
    return {
      status: st,
      jobId: String(res.json.jobId ?? ''),
      episodeKey: params.episodeKey,
      provider: typeof res.json.provider === 'string' ? res.json.provider : undefined,
      etaSeconds:
        typeof res.json.etaSeconds === 'number' ? res.json.etaSeconds : undefined,
    };
  }

  const note = normalizeServerNotePayload(res.json, params.episodeKey);
  note.cachedHit = true;
  return {
    status: 'ready',
    note,
    costMicros: note.costMicros,
    balanceMicros: note.balanceMicros,
    balanceUsd: note.balanceUsd,
  };
}

export async function queueEpisodeNoteApi(params: {
  payload: QueueNoteRequestPayload;
  creditKey: string;
  apiBaseUrl?: string;
  fetchImpl?: NotesFetchLike;
}): Promise<QueueNoteResponse> {
  if (!isValidEpisodeKey(params.payload.episodeKey)) {
    throw new NotesApiError('INVALID_INPUT', 'Invalid episodeKey.');
  }
  const base = getNotesApiUrl(params.apiBaseUrl);
  const res = await fetchNotesJson(
    `${base}/queue`,
    {
      method: 'POST',
      creditKey: params.creditKey,
      body: JSON.stringify(params.payload),
    },
    params.fetchImpl
  );

  if (!res.ok || !res.json) {
    throwForNotesError(
      res.status,
      res.json,
      "Couldn't start notes for this episode. Please try again.",
      res.retryAfterSec
    );
  }

  const st = String(res.json.status ?? '').toLowerCase();
  if (st === 'ready') {
    const note = normalizeServerNotePayload(res.json, params.payload.episodeKey);
    return {
      status: 'ready',
      note,
      costMicros: note.costMicros,
      balanceMicros: note.balanceMicros,
      balanceUsd: note.balanceUsd,
    };
  }

  return {
    status: st === 'processing' ? 'processing' : 'queued',
    jobId: String(res.json.jobId ?? ''),
    episodeKey: params.payload.episodeKey,
    provider: typeof res.json.provider === 'string' ? res.json.provider : undefined,
    etaSeconds: typeof res.json.etaSeconds === 'number' ? res.json.etaSeconds : undefined,
    estimatedCostMicros:
      typeof res.json.estimatedMicros === 'number'
        ? res.json.estimatedMicros
        : typeof res.json.estimatedCostMicros === 'number'
          ? res.json.estimatedCostMicros
          : undefined,
  };
}

export async function pollNoteJobApi(params: {
  jobId: string;
  creditKey: string;
  apiBaseUrl?: string;
  fetchImpl?: NotesFetchLike;
}): Promise<PollNoteJobResponse> {
  const base = getNotesApiUrl(params.apiBaseUrl);
  const res = await fetchNotesJson(
    `${base}/jobs/${encodeURIComponent(params.jobId)}`,
    { method: 'GET', creditKey: params.creditKey },
    params.fetchImpl
  );
  if (!res.ok || !res.json) {
    throwForNotesError(
      res.status,
      res.json,
      'Could not check note transcription job.',
      res.retryAfterSec
    );
  }

  const j = res.json;
  const st = String(j.status ?? 'processing').toLowerCase();
  const status: PollNoteJobResponse['status'] =
    st === 'ready' || st === 'failed' || st === 'queued' || st === 'processing'
      ? st
      : 'processing';

  // `/jobs` nests the note. A ready job with `note: null` means the server could not load
  // it this time; the envelope alone would become an empty "ready" note, so leave it unset.
  const hasNoteObject =
    typeof j.note === 'object' && j.note !== null && !Array.isArray(j.note);
  const note =
    status === 'ready' && hasNoteObject
      ? normalizeServerNotePayload(
          j,
          typeof j.episodeKey === 'string' ? j.episodeKey : undefined
        )
      : undefined;

  return {
    jobId: typeof j.jobId === 'string' ? j.jobId : params.jobId,
    episodeKey: typeof j.episodeKey === 'string' ? j.episodeKey : note?.episodeKey ?? '',
    status,
    provider: formatProviderLabel(j.provider) ?? note?.provider,
    etaSeconds: typeof j.etaSeconds === 'number' ? j.etaSeconds : undefined,
    note,
    costMicros:
      typeof j.costMicros === 'number' ? j.costMicros : note?.costMicros,
    balanceMicros:
      typeof j.balanceMicros === 'number' ? j.balanceMicros : note?.balanceMicros,
    balanceUsd:
      typeof j.balanceUsd === 'number' ? j.balanceUsd : note?.balanceUsd,
    error: typeof j.error === 'string' ? j.error : undefined,
  };
}

/**
 * Formats `nowMs` at local-day precision: local midnight with the device's UTC offset
 * (`YYYY-MM-DDT00:00:00±HH:MM`, or `YYYY-MM-DDT00:00:00Z` when UTC+0). Keeps "today" and
 * "yesterday" accurate in every time zone while enabling same-day expansion caching.
 */
export function formatLocalMidnightIso(nowMs: number, tzOffsetMinOverride?: number): string {
  const d = new Date(nowMs);
  const offsetMin =
    tzOffsetMinOverride !== undefined ? Math.trunc(tzOffsetMinOverride) : d.getTimezoneOffset();
  const localWall =
    tzOffsetMinOverride !== undefined ? new Date(nowMs - offsetMin * 60_000) : d;
  const year = tzOffsetMinOverride !== undefined ? localWall.getUTCFullYear() : localWall.getFullYear();
  const month = (tzOffsetMinOverride !== undefined ? localWall.getUTCMonth() : localWall.getMonth()) + 1;
  const day = tzOffsetMinOverride !== undefined ? localWall.getUTCDate() : localWall.getDate();
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const datePart = `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}T00:00:00`;
  if (offsetMin === 0) return `${datePart}Z`;
  const sign = offsetMin < 0 ? '+' : '-';
  const absMin = Math.abs(offsetMin);
  const hh = pad2(Math.floor(absMin / 60));
  const mm = pad2(absMin % 60);
  return `${datePart}${sign}${hh}:${mm}`;
}

export const SEARCH_EXPAND_CACHE_MAX_ENTRIES = 100;

export function searchExpandCacheKey(query: string, nowIso: string): string {
  return `${query.trim().toLowerCase().replace(/\s+/g, ' ')}|${nowIso}`;
}

function stripBillingFromExpand(result: SearchExpandResult): SearchExpandResult {
  const { costMicros: _cost, balanceMicros: _balMicros, balanceUsd: _balUsd, ...rest } = result;
  return {
    ...rest,
    keywords: [...rest.keywords],
    synonyms: [...rest.synonyms],
    entities: [...rest.entities],
    ...(rest.guestFilters ? { guestFilters: [...rest.guestFilters] } : {}),
    ...(rest.topicFilters ? { topicFilters: [...rest.topicFilters] } : {}),
    ...(rest.dateRange ? { dateRange: { ...rest.dateRange } } : {}),
  };
}

function awaitWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onCancel: () => void
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    onCancel();
    return Promise.reject(createAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      onCancel();
      reject(createAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

/**
 * In-memory (RAM-only) LRU cache + in-flight sharing for `/search-expand`, keyed by
 * normalized query + local-day ISO string. Never writes to disk.
 */
export class SearchExpandCache {
  private readonly cache = new Map<string, SearchExpandResult>();
  private readonly inFlight = new Map<
    string,
    { controller: AbortController; waiters: number; promise: Promise<SearchExpandResult> }
  >();
  private readonly maxEntries: number;

  constructor(maxEntries = SEARCH_EXPAND_CACHE_MAX_ENTRIES) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  get size(): number {
    return this.cache.size;
  }

  clear(): void {
    this.cache.clear();
  }

  get(query: string, nowIso: string): SearchExpandResult | undefined {
    const key = searchExpandCacheKey(query, nowIso);
    const hit = this.cache.get(key);
    if (!hit) return undefined;
    this.cache.delete(key);
    this.cache.set(key, hit);
    return stripBillingFromExpand(hit);
  }

  async getOrLoad(params: {
    query: string;
    nowIso: string;
    signal?: AbortSignal;
    load: (signal: AbortSignal) => Promise<SearchExpandResult>;
  }): Promise<SearchExpandResult> {
    if (params.signal?.aborted) throw createAbortError();
    const cached = this.get(params.query, params.nowIso);
    if (cached) return cached;

    const key = searchExpandCacheKey(params.query, params.nowIso);
    const existing = this.inFlight.get(key);
    if (existing) {
      existing.waiters += 1;
      let decremented = false;
      const releaseWaiter = (abortIfEmpty: boolean) => {
        if (decremented) return;
        decremented = true;
        existing.waiters -= 1;
        if (abortIfEmpty && existing.waiters <= 0) {
          existing.controller.abort();
        }
      };
      try {
        const res = await awaitWithSignal(existing.promise, params.signal, () => releaseWaiter(true));
        releaseWaiter(false);
        return stripBillingFromExpand(res);
      } catch (err) {
        releaseWaiter(false);
        throw err;
      }
    }

    const controller = new AbortController();
    const entry = {
      controller,
      waiters: 1,
      promise: null as unknown as Promise<SearchExpandResult>,
    };
    entry.promise = params
      .load(controller.signal)
      .then((res) => {
        this.remember(key, res);
        return res;
      })
      .finally(() => {
        if (this.inFlight.get(key) === entry) {
          this.inFlight.delete(key);
        }
      });
    // Prevent unhandled rejection when every waiter aborts and cancels `controller`.
    entry.promise.catch(() => {});
    this.inFlight.set(key, entry);

    let decremented = false;
    const releaseWaiter = (abortIfEmpty: boolean) => {
      if (decremented) return;
      decremented = true;
      entry.waiters -= 1;
      if (abortIfEmpty && entry.waiters <= 0) {
        entry.controller.abort();
      }
    };
    try {
      const res = await awaitWithSignal(entry.promise, params.signal, () => releaseWaiter(true));
      releaseWaiter(false);
      return res;
    } catch (err) {
      releaseWaiter(false);
      throw err;
    }
  }

  private remember(key: string, result: SearchExpandResult): void {
    this.cache.delete(key);
    this.cache.set(key, stripBillingFromExpand(result));
    while (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }
}

export async function searchExpandApi(params: {
  query: string;
  nowIso: string;
  creditKey: string;
  apiBaseUrl?: string;
  fetchImpl?: NotesFetchLike;
  signal?: AbortSignal;
}): Promise<SearchExpandResult> {
  const base = getNotesApiUrl(params.apiBaseUrl);
  const res = await fetchNotesJson(
    `${base}/search-expand`,
    {
      method: 'POST',
      creditKey: params.creditKey,
      body: JSON.stringify({
        query: params.query.trim(),
        nowIso: params.nowIso,
      }),
      timeoutMs: NOTES_SEARCH_TIMEOUT_MS,
      signal: params.signal,
    },
    params.fetchImpl
  );
  if (!res.ok || !res.json) {
    throwForNotesError(
      res.status,
      res.json,
      'AI query expansion unavailable.',
      res.retryAfterSec
    );
  }

  const j = res.json;
  const rawRange =
    j.dateRange && typeof j.dateRange === 'object'
      ? (j.dateRange as Record<string, unknown>)
      : undefined;
  const dateRange = rawRange
    ? parseIsoDateRange({
        startIso: typeof rawRange.startIso === 'string' ? rawRange.startIso : undefined,
        endIso: typeof rawRange.endIso === 'string' ? rawRange.endIso : undefined,
        label: typeof rawRange.label === 'string' ? rawRange.label : undefined,
      })
    : undefined;

  return {
    keywords: toStringArray(j.keywords),
    synonyms: toStringArray(j.synonyms),
    entities: toStringArray(j.entities),
    guestFilters: toStringArray(j.guestFilters),
    topicFilters: toStringArray(j.topicFilters),
    wantsTopics: Boolean(j.wantsTopics),
    wantsClips: Boolean(j.wantsClips),
    dateRange,
    intentSummary: typeof j.intentSummary === 'string' ? j.intentSummary : undefined,
    provider: formatProviderLabel(j.provider),
    costMicros: typeof j.costMicros === 'number' ? j.costMicros : undefined,
    balanceMicros: typeof j.balanceMicros === 'number' ? j.balanceMicros : undefined,
    balanceUsd: typeof j.balanceUsd === 'number' ? j.balanceUsd : undefined,
  };
}

export async function searchRerankApi(params: {
  query: string;
  candidates: SearchRerankCandidate[];
  creditKey: string;
  apiBaseUrl?: string;
  fetchImpl?: NotesFetchLike;
  signal?: AbortSignal;
}): Promise<SearchRerankResponse> {
  const base = getNotesApiUrl(params.apiBaseUrl);
  const capped = params.candidates.slice(0, MAX_RERANK_CANDIDATES).map((c) => ({
    episodeKey: c.episodeKey,
    podcastTitle: c.podcastTitle,
    episodeTitle: c.episodeTitle,
    publishedAt: c.publishedAt,
    ...(c.durationSec && c.durationSec > 0 ? { durationSec: Math.round(c.durationSec) } : {}),
    excerpt: c.excerpt.slice(0, MAX_RERANK_EXCERPT_CHARS),
    ...(c.summary ? { summary: c.summary.slice(0, 400) } : {}),
    ...(c.highlights && c.highlights.length > 0
      ? {
          highlights: c.highlights.slice(0, 6).map((h) => ({
            timeSec: Math.max(0, Math.floor(h.timeSec)),
            text: h.text.slice(0, 160),
          })),
        }
      : {}),
    ...(c.transcriptSlices && c.transcriptSlices.length > 0
      ? {
          transcriptSlices: c.transcriptSlices
            .slice(0, MAX_RERANK_SLICES_PER_CANDIDATE)
            .map((s) => ({
              startSec: Math.max(0, Math.floor(s.startSec)),
              endSec: Math.ceil(s.endSec),
              text: s.text.slice(0, MAX_RERANK_SLICE_CHARS),
            })),
        }
      : {}),
  }));

  const res = await fetchNotesJson(
    `${base}/search-rerank`,
    {
      method: 'POST',
      creditKey: params.creditKey,
      body: JSON.stringify({
        query: params.query.trim(),
        candidates: capped,
      }),
      timeoutMs: NOTES_SEARCH_TIMEOUT_MS,
      signal: params.signal,
    },
    params.fetchImpl
  );
  if (!res.ok || !res.json) {
    throwForNotesError(
      res.status,
      res.json,
      'AI search rerank unavailable.',
      res.retryAfterSec
    );
  }

  const j = res.json;
  const rawRanked = Array.isArray(j.ranked) ? j.ranked : [];
  const ranked: SearchRerankItem[] = rawRanked
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => {
      const rawSec = item.bestTimestampSec;
      const parsedSec =
        typeof rawSec === 'number' && Number.isFinite(rawSec) && rawSec >= 0
          ? Math.floor(rawSec)
          : undefined;
      const topicsCovered = toStringArray(item.topicsCovered);
      const clips = sanitizeAudioClips(item.clips);
      return {
        episodeKey: String(item.episodeKey ?? ''),
        relevanceScore: Number(item.relevanceScore) || 0,
        matchReason:
          typeof item.matchReason === 'string' && item.matchReason.trim()
            ? item.matchReason.trim()
            : 'Semantic AI match',
        topicsCovered: topicsCovered.length > 0 ? topicsCovered : undefined,
        bestTimestampSec: parsedSec,
        matchedQuote:
          typeof item.matchedQuote === 'string' && item.matchedQuote.trim()
            ? item.matchedQuote.trim()
            : undefined,
        clips: clips.length > 0 ? clips : undefined,
      };
    })
    .filter((item) => Boolean(item.episodeKey));

  const allTopicsCovered = toStringArray(j.allTopicsCovered);

  return {
    answer: typeof j.answer === 'string' ? j.answer.trim() : '',
    allTopicsCovered: allTopicsCovered.length > 0 ? allTopicsCovered : undefined,
    ranked,
    provider: formatProviderLabel(j.provider),
    costMicros: typeof j.costMicros === 'number' ? j.costMicros : undefined,
    balanceMicros: typeof j.balanceMicros === 'number' ? j.balanceMicros : undefined,
    balanceUsd: typeof j.balanceUsd === 'number' ? j.balanceUsd : undefined,
  };
}

function aggregateTopicsFromHits(hits: NoteSearchHit[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const h of hits) {
    for (const t of h.topicsCovered ?? []) {
      const key = t.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(t);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 2-Stage Privacy-Preserving Hybrid LLM Search Orchestrator (Pure / Testable)
// ---------------------------------------------------------------------------

/**
 * Executes Pine's 2-Stage Privacy-Preserving Hybrid Search:
 *  - Stage 1: Instant on-device temporal/guest/topic/clip intent parser + BM25 search.
 *  - Stage 2 (if `useAi && creditKey && hasCredits`):
 *     1. `POST /api/notes/search-expand` with ONLY `{ query, nowIso }`
 *     2. Local multi-facet search + topic transcript slice extraction
 *     3. `POST /api/notes/search-rerank` with ONLY top <= 12 compact excerpts & slices
 *  - Gracefully degrades to local / expanded-local results on offline, $0 balance, or error.
 */
export async function searchNotesHybridPure(params: {
  notes: EpisodeNote[];
  query: string;
  nowMs?: number;
  useAi: boolean;
  creditKey?: string | null;
  hasCredits: boolean;
  apiBaseUrl?: string;
  fetchImpl?: NotesFetchLike;
  bookmarksByEpisodeKey?: Record<string, BookmarkLike[]>;
  signal?: AbortSignal;
  expandCache?: SearchExpandCache;
}): Promise<HybridSearchResult> {
  const nowMs = params.nowMs ?? Date.now();
  const trimmed = params.query.trim();
  const localIntent = parseNaturalSearchIntent(trimmed, nowMs);

  const localHits = searchNotesLocally(params.notes, trimmed, {
    nowMs,
    bookmarksByEpisodeKey: params.bookmarksByEpisodeKey,
  });

  const localAllTopics = aggregateTopicsFromHits(localHits);
  const hasReadyNotes = params.notes.some((n) => n.status === 'ready');

  if (
    !trimmed ||
    !hasReadyNotes ||
    !params.useAi ||
    !params.creditKey ||
    !params.hasCredits ||
    params.signal?.aborted
  ) {
    return {
      query: trimmed,
      mode: 'local',
      allTopicsCovered: localAllTopics.length > 0 ? localAllTopics : undefined,
      wantsClips: localIntent.wantsClips,
      wantsTopics: localIntent.wantsTopics,
      dateRangeLabel: localIntent.dateRange?.label,
      hits: localHits,
    };
  }

  let totalCostMicros = 0;
  let updatedBalanceMicros: number | undefined;
  let updatedBalanceUsd: number | undefined;

  const localDayIso = formatLocalMidnightIso(nowMs);
  const creditKey = params.creditKey;

  let expanded: SearchExpandResult | undefined;
  try {
    const loadExpand = (signal?: AbortSignal) =>
      searchExpandApi({
        query: trimmed,
        nowIso: localDayIso,
        creditKey,
        apiBaseUrl: params.apiBaseUrl,
        fetchImpl: params.fetchImpl,
        signal,
      });
    expanded = params.expandCache
      ? await params.expandCache.getOrLoad({
          query: trimmed,
          nowIso: localDayIso,
          signal: params.signal,
          load: loadExpand,
        })
      : await loadExpand(params.signal);
    if (expanded.costMicros) totalCostMicros += expanded.costMicros;
    if (expanded.balanceMicros !== undefined) {
      updatedBalanceMicros = expanded.balanceMicros;
      updatedBalanceUsd = expanded.balanceUsd ?? microsToUsd(expanded.balanceMicros);
    }
  } catch (err) {
    if (params.signal?.aborted || isAbortError(err)) {
      return {
        query: trimmed,
        mode: 'local',
        allTopicsCovered: localAllTopics.length > 0 ? localAllTopics : undefined,
        wantsClips: localIntent.wantsClips,
        wantsTopics: localIntent.wantsTopics,
        dateRangeLabel: localIntent.dateRange?.label,
        hits: localHits,
      };
    }
    if (err instanceof NotesApiError && err.balanceMicros !== undefined) {
      updatedBalanceMicros = err.balanceMicros;
      updatedBalanceUsd = microsToUsd(err.balanceMicros);
    }
    return {
      query: trimmed,
      mode: 'local',
      allTopicsCovered: localAllTopics.length > 0 ? localAllTopics : undefined,
      wantsClips: localIntent.wantsClips,
      wantsTopics: localIntent.wantsTopics,
      dateRangeLabel: localIntent.dateRange?.label,
      hits: localHits,
      degradedReason:
        err instanceof Error ? err.message : 'Offline — showing instant on-device results.',
      updatedBalanceMicros,
      updatedBalanceUsd,
    };
  }

  // Stop before billing `/search-rerank` if the query was superseded during `/search-expand`.
  if (params.signal?.aborted) {
    return {
      query: trimmed,
      mode: 'local',
      allTopicsCovered: localAllTopics.length > 0 ? localAllTopics : undefined,
      wantsClips: localIntent.wantsClips,
      wantsTopics: localIntent.wantsTopics,
      dateRangeLabel: localIntent.dateRange?.label,
      hits: localHits,
      ...(totalCostMicros > 0 ? { totalCostMicros } : {}),
      updatedBalanceMicros,
      updatedBalanceUsd,
    };
  }

  const expandedHits = searchNotesLocally(params.notes, trimmed, {
    nowMs,
    expanded,
    limit: 24,
    bookmarksByEpisodeKey: params.bookmarksByEpisodeKey,
  });

  const wantsClips = Boolean(localIntent.wantsClips || expanded.wantsClips);
  const wantsTopics = Boolean(localIntent.wantsTopics || expanded.wantsTopics);
  const resolvedDateLabel = expanded.dateRange?.label ?? localIntent.dateRange?.label;
  const expandedAllTopics = aggregateTopicsFromHits(expandedHits);

  if (expandedHits.length === 0) {
    return {
      query: trimmed,
      mode: 'ai_expanded_local',
      wantsClips,
      wantsTopics,
      dateRangeLabel: resolvedDateLabel,
      hits: [],
      totalCostMicros,
      updatedBalanceMicros,
      updatedBalanceUsd,
    };
  }

  const sliceTopicTerms = Array.from(
    new Set([
      ...localIntent.topicFilters,
      ...(expanded.topicFilters ?? []),
      ...(wantsClips ? expanded.keywords : []),
    ])
  );
  const candidates = buildRerankCandidates(
    expandedHits,
    MAX_RERANK_CANDIDATES,
    MAX_RERANK_EXCERPT_CHARS,
    sliceTopicTerms
  );

  try {
    const reranked = await searchRerankApi({
      query: trimmed,
      candidates,
      creditKey,
      apiBaseUrl: params.apiBaseUrl,
      fetchImpl: params.fetchImpl,
      signal: params.signal,
    });

    if (reranked.costMicros) totalCostMicros += reranked.costMicros;
    if (reranked.balanceMicros !== undefined) {
      updatedBalanceMicros = reranked.balanceMicros;
      updatedBalanceUsd = reranked.balanceUsd ?? microsToUsd(reranked.balanceMicros);
    }

    const hitByKey = new Map(expandedHits.map((h) => [h.note.episodeKey, h]));
    const mergedHits: NoteSearchHit[] = [];
    const seenKeys = new Set<string>();

    for (const item of reranked.ranked) {
      const base = hitByKey.get(item.episodeKey);
      if (!base || seenKeys.has(item.episodeKey)) continue;
      seenKeys.add(item.episodeKey);
      const clampedClips = item.clips
        ? sanitizeAudioClips(item.clips, base.note.durationSec || undefined)
        : [];
      const mergedClips =
        clampedClips.length > 0 ? clampedClips : base.clips;
      const mergedTopics =
        item.topicsCovered && item.topicsCovered.length > 0
          ? item.topicsCovered
          : base.topicsCovered;

      mergedHits.push({
        ...base,
        score: item.relevanceScore > 0 ? item.relevanceScore : base.score,
        matchReason: item.matchReason || base.matchReason,
        matchedQuote: item.matchedQuote || mergedClips?.[0]?.quote || base.matchedQuote,
        bestTimestampSec:
          item.bestTimestampSec !== undefined
            ? item.bestTimestampSec
            : mergedClips?.[0]?.startSec !== undefined
              ? mergedClips[0].startSec
              : base.bestTimestampSec,
        topicsCovered: mergedTopics,
        clips: mergedClips,
        source: 'ai_rerank',
      });
    }

    // Append any remaining local hits not explicitly returned by reranker
    for (const h of expandedHits) {
      if (!seenKeys.has(h.note.episodeKey)) {
        mergedHits.push(h);
      }
    }

    const allTopics =
      reranked.allTopicsCovered && reranked.allTopicsCovered.length > 0
        ? reranked.allTopicsCovered
        : aggregateTopicsFromHits(mergedHits);

    return {
      query: trimmed,
      mode: 'ai_enhanced',
      aiAnswer: reranked.answer || expanded.intentSummary || undefined,
      allTopicsCovered: allTopics.length > 0 ? allTopics : undefined,
      wantsClips,
      wantsTopics,
      dateRangeLabel: resolvedDateLabel,
      hits: mergedHits,
      totalCostMicros,
      updatedBalanceMicros,
      updatedBalanceUsd,
    };
  } catch (err) {
    if (params.signal?.aborted || isAbortError(err)) {
      return {
        query: trimmed,
        mode: 'ai_expanded_local',
        allTopicsCovered: expandedAllTopics.length > 0 ? expandedAllTopics : undefined,
        wantsClips,
        wantsTopics,
        dateRangeLabel: resolvedDateLabel,
        hits: expandedHits,
        totalCostMicros,
        updatedBalanceMicros,
        updatedBalanceUsd,
      };
    }
    if (err instanceof NotesApiError && err.balanceMicros !== undefined) {
      updatedBalanceMicros = err.balanceMicros;
      updatedBalanceUsd = microsToUsd(err.balanceMicros);
    }
    return {
      query: trimmed,
      mode: 'ai_expanded_local',
      allTopicsCovered: expandedAllTopics.length > 0 ? expandedAllTopics : undefined,
      wantsClips,
      wantsTopics,
      dateRangeLabel: resolvedDateLabel,
      hits: expandedHits,
      degradedReason:
        err instanceof Error ? err.message : 'AI rerank unavailable — showing expanded local matches.',
      totalCostMicros,
      updatedBalanceMicros,
      updatedBalanceUsd,
    };
  }
}

/**
 * Helper to create a clean local `EpisodeNote` stub when recording a listened episode
 * (either `pending_backfill` at $0 balance or `queued` when credits are available).
 */
export function createLocalEpisodeNoteStub(params: {
  episodeId?: string;
  podcastId?: string;
  podcastTitle: string;
  episodeTitle: string;
  artworkUrl?: string;
  feedUrl: string;
  episodeGuid: string;
  mediaUrl: string;
  transcriptUrl?: string;
  publishedAt?: number;
  listenedAt?: number;
  durationSec?: number;
  status?: NoteStatus;
}): EpisodeNote {
  const episodeKey = computeEpisodeKey({
    feedUrl: params.feedUrl,
    guid: params.episodeGuid,
    mediaUrl: params.mediaUrl,
  });
  const now = Date.now();
  return {
    id: episodeKey,
    episodeKey,
    episodeId: params.episodeId,
    podcastId: params.podcastId,
    podcastTitle: params.podcastTitle || 'Unknown Podcast',
    episodeTitle: params.episodeTitle || 'Untitled Episode',
    artworkUrl: params.artworkUrl,
    feedUrl: params.feedUrl,
    episodeGuid: params.episodeGuid,
    mediaUrl: params.mediaUrl,
    transcriptUrl: params.transcriptUrl,
    publishedAt: params.publishedAt ?? 0,
    listenedAt: params.listenedAt ?? now,
    durationSec: Math.max(0, Math.round(params.durationSec ?? 0)),
    status: params.status ?? 'pending_backfill',
    summary: '',
    highlights: [],
    booksAndTools: [],
    peopleAndOrgs: [],
    links: [],
    figuresAndQuotes: [],
    tags: [],
    transcript: [],
    notesMarkdown: '',
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Merges a completed `ServerNoteContent` into a local `EpisodeNote`, regenerating
 * canonical Markdown & filename so every ready note has complete YAML frontmatter.
 */
export function applyServerNoteToLocal(
  existing: EpisodeNote,
  server: ServerNoteContent
): EpisodeNote {
  const now = Date.now();
  const resolvedDuration = existing.durationSec || server.durationSec || 0;
  // Ad times belong to the server's cut: only its lengths bound them, never the feed's.
  const serverBoundSec = server.measuredDurationSec ?? server.durationSec;
  const mergedAdSegments =
    server.adSegments !== undefined
      ? normalizeAdSegments(server.adSegments, serverBoundSec, 'ai')
      : existing.adSegments;
  const mergedPossibleAdSegments =
    server.possibleAdSegments !== undefined
      ? normalizeAdSegments(server.possibleAdSegments, serverBoundSec, 'ai')
      : existing.possibleAdSegments;
  const cleanTranscript = stripAdSegmentsFromTranscript(
    server.transcript,
    mergedAdSegments
  );

  const merged: EpisodeNote = {
    ...existing,
    podcastTitle: existing.podcastTitle || server.podcastTitle || 'Unknown Podcast',
    episodeTitle: existing.episodeTitle || server.episodeTitle || 'Untitled Episode',
    publishedAt: existing.publishedAt || server.publishedAt || 0,
    durationSec: resolvedDuration,
    status: 'ready',
    jobId: undefined,
    etaSeconds: undefined,
    errorMessage: undefined,
    provider: server.provider ?? existing.provider,
    summary: server.summary,
    highlights: server.highlights,
    booksAndTools: server.booksAndTools,
    peopleAndOrgs: server.peopleAndOrgs,
    links: server.links,
    figuresAndQuotes: server.figuresAndQuotes,
    tags: server.tags,
    transcript: cleanTranscript,
    adSegments: mergedAdSegments,
    ...(mergedPossibleAdSegments !== undefined
      ? { possibleAdSegments: mergedPossibleAdSegments }
      : {}),
    // The server's measurement of the cut these ad times came from, or none: never the feed's.
    measuredDurationSec: server.measuredDurationSec,
    costMicros: server.costMicros ?? existing.costMicros,
    cachedHit: server.cachedHit ?? existing.cachedHit,
    updatedAt: now,
  };
  // Leave `localMdFilename` unassigned until `writeNoteMarkdownFile` checks disk collisions!
  merged.notesMarkdown = generateNoteMarkdown(merged);
  return merged;
}

// ---------------------------------------------------------------------------
// Podcast Archive Mode (paid cloud storage of episode audio)
// ---------------------------------------------------------------------------

export interface ArchivePreferences {
  enabled: boolean;
  /** Canonicalized feed URLs of podcasts the user turned OFF for archiving. */
  excludedFeedUrls: string[];
}

export const DEFAULT_ARCHIVE_PREFERENCES: ArchivePreferences = {
  enabled: false,
  excludedFeedUrls: [],
};

export interface ArchivedEpisodeItem {
  episodeKey: string;
  podcastTitle?: string;
  episodeTitle?: string;
  /**
   * Feed, guid and artwork: listed by the server for a public feed, or recorded when this
   * device archived the episode. They let any device match and restore the copy.
   */
  feedUrl?: string;
  guid?: string;
  artworkUrl?: string;
  /** Original publish date: listed by the server, or recorded when this device archived it. */
  publishedAtMs?: number;
  durationSec?: number;
  /** Stored audio size in bytes. */
  bytes: number;
  archivedAtMs: number;
  /** Estimated monthly storage cost for this episode in micros. */
  monthlyCostMicros: number;
  /** True when other listeners also archive this episode (half-price storage). */
  isShared: boolean;
  status: 'active' | 'grace';
  /** When in grace: epoch ms after which the episode is deleted unless credits are added. */
  graceUntilMs?: number;
}

export interface ArchiveListResponse {
  configured: boolean;
  items: ArchivedEpisodeItem[];
  totalBytes: number;
  monthlyCostMicros: number;
  inGraceCount: number;
  earliestGraceUntilMs: number | null;
  standardUsdPerGbMonth: number;
  sharedUsdPerGbMonth: number;
  /** The server's grace period in days; null when it sent none (pricing's value applies). */
  graceDays: number | null;
}

export interface ArchiveStoreInput {
  episodeKey: string;
  mediaUrl: string;
  feedUrl?: string;
  guid?: string;
  /** A private feed's source hash (`computePrivateSourceHash`), sent in place of its feed. */
  sourceHash?: string;
  /** A private feed's guid hash (`computeEpisodeIdHash`), sent in place of its guid. */
  episodeIdHash?: string;
  podcastTitle?: string;
  episodeTitle?: string;
  /** Details the server keeps with this listener's copy (see doc/modules/backend.md). */
  publishedAtMs?: number;
  durationMs?: number;
  artworkUrl?: string;
}

/** Decimal units, as the server bills Archive storage (`BYTES_PER_DECIMAL_GB` in its cacheStore.mjs). */
const BYTES_PER_MB = 1_000_000;
const BYTES_PER_GB = 1_000_000_000;
const BYTES_PER_TB = 1_000_000_000_000;
/** A copy two or more wallets hold costs each of them half (the server's shared discount). */
const ARCHIVE_SHARED_MULTIPLIER = 0.5;

/**
 * Monthly storage cost in micros for `bytes` at `microsPerGbMonth` (minimum 1 micro if non-empty),
 * rounded in the server's order: bytes x rate, divided and rounded up, then the shared half.
 */
export function estimateArchiveMonthlyMicros(
  bytes: number,
  microsPerGbMonth: number = DEFAULT_ARCHIVE_MICROS_PER_GB_MONTH,
  shared = false
): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  const base = Math.max(1, Math.ceil((bytes * microsPerGbMonth) / BYTES_PER_GB));
  return shared ? Math.max(1, Math.ceil(base * ARCHIVE_SHARED_MULTIPLIER)) : base;
}

/** Formats bytes as decimal MB / GB / TB (e.g. `0 MB`, `1.42 GB`, `1.25 TB`), the units Archive bills. */
export function formatArchiveSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const MB = BYTES_PER_MB;
  const GB = BYTES_PER_GB;
  const TB = BYTES_PER_TB;
  if (bytes >= TB) return `${(bytes / TB).toFixed(2)} TB`;
  if (bytes >= GB) return `${(bytes / GB).toFixed(2)} GB`;
  if (bytes >= MB) return `${(bytes / MB).toFixed(bytes >= 100 * MB ? 0 : 1)} MB`;
  return '< 1 MB';
}

/** Formats a monthly cost like `$0.01/mo` (sub-cent values show as `<$0.01/mo`). */
export function formatArchiveMonthlyCost(micros: number): string {
  if (!Number.isFinite(micros) || micros <= 0) return '$0.00/mo';
  const usd = micros / MICROS_PER_USD;
  if (usd < 0.01) return '<$0.01/mo';
  return `$${usd.toFixed(2)}/mo`;
}

/** Whole days remaining (rounded up, min 0) until `untilMs`. */
export function daysUntil(untilMs: number, nowMs: number = Date.now()): number {
  if (!Number.isFinite(untilMs)) return 0;
  return Math.max(0, Math.ceil((untilMs - nowMs) / 86_400_000));
}

export function normalizeArchivePreferences(raw: unknown): ArchivePreferences {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_ARCHIVE_PREFERENCES, excludedFeedUrls: [] };
  const o = raw as Record<string, unknown>;
  return {
    enabled: o.enabled === true,
    excludedFeedUrls: normalizeExcludedFeedUrls(o.excludedFeedUrls),
  };
}

function finiteNonNeg(v: unknown, fb = 0): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fb;
}

function toEpochMs(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v > 1e12 ? Math.round(v) : Math.round(v * 1000);
  if (typeof v === 'string' && v.trim()) {
    const p = Date.parse(v);
    if (Number.isFinite(p)) return p;
  }
  return undefined;
}

/** A field already in milliseconds; toEpochMs would read a date before 2001 as seconds. */
function millisField(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : undefined;
}

// Bounds the server also applies to the details it keeps with an archived copy.
const ARCHIVE_DETAIL_URL_MAX_CHARS = 2048;
const ARCHIVE_DETAIL_GUID_MAX_CHARS = 512;
const ARCHIVE_EARLIEST_PUBLISH_MS = Date.UTC(1990, 0, 1);
// Feeds may date an episode a little ahead (time zones, scheduled posts); further is a bad clock.
const ARCHIVE_PUBLISH_LEAD_MS = 2 * 86_400_000;
const ARCHIVE_MAX_DURATION_SEC = 48 * 60 * 60;
const MS_PER_SECOND = 1000;
const WEB_URL = /^https?:\/\/\S+$/i;

type ArchivedItemDetails = Pick<
  ArchivedEpisodeItem,
  'feedUrl' | 'guid' | 'artworkUrl' | 'publishedAtMs' | 'durationSec'
>;

function detailWebUrl(v: unknown): string | undefined {
  const url = typeof v === 'string' ? v.trim() : '';
  return url.length <= ARCHIVE_DETAIL_URL_MAX_CHARS && WEB_URL.test(url) ? url : undefined;
}

function detailPublishedAtMs(o: Record<string, unknown>, nowMs: number): number | undefined {
  const ms = millisField(o.publishedAtMs) ?? toEpochMs(o.publishedAt);
  return ms !== undefined && ms >= ARCHIVE_EARLIEST_PUBLISH_MS && ms <= nowMs + ARCHIVE_PUBLISH_LEAD_MS
    ? ms
    : undefined;
}

/** The server sends milliseconds; items this device saved earlier hold seconds. */
function detailDurationSec(o: Record<string, unknown>): number | undefined {
  const raw = typeof o.durationMs === 'number' ? o.durationMs / MS_PER_SECOND : o.durationSec;
  const sec = typeof raw === 'number' && Number.isFinite(raw) ? Math.round(raw) : 0;
  return sec > 0 && sec <= ARCHIVE_MAX_DURATION_SEC ? sec : undefined;
}

/**
 * An archived copy's optional details, each kept only when valid. The same parser reads this
 * device's own saved list, so http and userinfo addresses pass: the server lists only https
 * artwork and public feeds, so such an address can only be this device's own record.
 */
function archivedItemDetails(o: Record<string, unknown>, nowMs: number): ArchivedItemDetails {
  const guid = typeof o.guid === 'string' ? o.guid.trim() : '';
  const details: ArchivedItemDetails = {
    feedUrl: detailWebUrl(o.feedUrl),
    guid: guid && guid.length <= ARCHIVE_DETAIL_GUID_MAX_CHARS ? guid : undefined,
    artworkUrl: detailWebUrl(o.artworkUrl),
    publishedAtMs: detailPublishedAtMs(o, nowMs),
    durationSec: detailDurationSec(o),
  };
  for (const field of Object.keys(details) as (keyof ArchivedItemDetails)[]) {
    if (details[field] === undefined) delete details[field];
  }
  return details;
}

export function normalizeArchivedEpisodeItem(
  raw: unknown,
  microsPerGbMonth: number = DEFAULT_ARCHIVE_MICROS_PER_GB_MONTH
): ArchivedEpisodeItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const episodeKey = typeof o.episodeKey === 'string' ? o.episodeKey.trim().toLowerCase() : '';
  if (!isValidEpisodeKey(episodeKey)) return null;
  const bytes = Math.round(finiteNonNeg(o.bytes ?? o.sizeBytes ?? o.size));
  const isShared = Boolean(o.isShared) || finiteNonNeg(o.ownerCount) >= 2;
  const graceUntilMs = toEpochMs(o.graceUntilMs ?? o.graceUntil ?? o.graceEndsAt);
  const status: 'active' | 'grace' =
    o.status === 'grace' ||
    o.inGrace === true ||
    (o.inGrace === undefined && graceUntilMs !== undefined && o.status !== 'active')
      ? 'grace'
      : 'active';
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const monthly = finiteNonNeg(o.monthlyCostMicros, -1);
  return {
    episodeKey,
    podcastTitle: str(o.podcastTitle),
    episodeTitle: str(o.episodeTitle),
    ...archivedItemDetails(o, Date.now()),
    bytes,
    archivedAtMs: toEpochMs(o.archivedAtMs ?? o.archivedAt ?? o.createdAt) ?? Date.now(),
    monthlyCostMicros:
      monthly >= 0 ? Math.round(monthly) : estimateArchiveMonthlyMicros(bytes, microsPerGbMonth, isShared),
    isShared,
    status,
    ...(status === 'grace' && graceUntilMs !== undefined ? { graceUntilMs } : {}),
  };
}

/** The grace period the server sent with the list, in whole days, or null when it sent none. */
function listGraceDays(raw: Record<string, unknown>): number | null {
  const pricing = raw.pricing && typeof raw.pricing === 'object' ? (raw.pricing as Record<string, unknown>) : {};
  for (const value of [raw.graceDays, raw.archiveGraceDays, pricing.archiveGraceDays]) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.round(value);
  }
  return null;
}

export function normalizeArchiveListResponse(raw: Record<string, unknown>): ArchiveListResponse {
  const pricing = normalizePricing(raw.pricing ?? raw);
  const rawItems = Array.isArray(raw.items) ? raw.items : Array.isArray(raw.episodes) ? raw.episodes : [];
  const items: ArchivedEpisodeItem[] = [];
  const seen = new Set<string>();
  for (const r of rawItems) {
    const it = normalizeArchivedEpisodeItem(r, pricing.archiveMicrosPerGbMonth);
    if (it && !seen.has(it.episodeKey)) {
      seen.add(it.episodeKey);
      items.push(it);
    }
  }
  const totalBytes = Math.round(
    finiteNonNeg(raw.totalBytes, items.reduce((n, it) => n + it.bytes, 0))
  );
  const monthlyCostMicros = Math.round(
    finiteNonNeg(raw.monthlyCostMicros, items.reduce((n, it) => n + it.monthlyCostMicros, 0))
  );
  const graceItems = items.filter((it) => it.status === 'grace');
  const earliestFromItems = graceItems
    .map((it) => it.graceUntilMs)
    .filter((v): v is number => typeof v === 'number')
    .sort((a, b) => a - b)[0];
  const earliestRaw = toEpochMs(raw.earliestGraceUntilMs ?? raw.earliestGraceUntil);
  return {
    configured: raw.configured === undefined ? true : Boolean(raw.configured),
    items,
    totalBytes,
    monthlyCostMicros,
    inGraceCount: Math.round(finiteNonNeg(raw.inGraceCount, graceItems.length)),
    earliestGraceUntilMs: earliestRaw ?? earliestFromItems ?? null,
    standardUsdPerGbMonth: finiteNonNeg(raw.standardUsdPerGbMonth, pricing.archiveUsdPerGbMonth) || DEFAULT_ARCHIVE_USD_PER_GB_MONTH,
    sharedUsdPerGbMonth:
      finiteNonNeg(raw.sharedUsdPerGbMonth, pricing.archiveUsdPerGbMonth / 2) ||
      DEFAULT_ARCHIVE_SHARED_USD_PER_GB_MONTH,
    graceDays: listGraceDays(raw),
  };
}

function requireCreditKeyForArchive(creditKey: string | null | undefined): string {
  const key = normalizeCreditKey(creditKey);
  if (!key) throw new NotesApiError('UNAUTHORIZED', 'Add credits to use Archive Podcasts.');
  return key;
}

export async function archiveEpisodeApi(params: {
  creditKey: string;
  input: ArchiveStoreInput;
  apiBaseUrl?: string;
  fetchImpl?: NotesFetchLike;
}): Promise<{ item: ArchivedEpisodeItem | null; balanceMicros?: number }> {
  const key = requireCreditKeyForArchive(params.creditKey);
  if (!isValidEpisodeKey(params.input.episodeKey)) {
    throw new NotesApiError('INVALID_INPUT', 'Invalid episode.');
  }
  if (!/^https?:\/\//i.test((params.input.mediaUrl ?? '').trim())) {
    throw new NotesApiError('INVALID_INPUT', 'Only podcast episodes with a web link can be archived.');
  }
  const base = getNotesApiUrl(params.apiBaseUrl);
  const res = await fetchNotesJson(
    `${base}/archive/store`,
    {
      method: 'POST',
      creditKey: key,
      body: JSON.stringify(params.input),
      timeoutMs: NOTES_ARCHIVE_STORE_TIMEOUT_MS,
    },
    params.fetchImpl
  );
  if (!res.ok || !res.json) {
    throwForNotesError(res.status, res.json, "Couldn't archive this episode right now.", res.retryAfterSec);
  }
  const itemRaw = res.json.item ?? res.json.episode ?? res.json;
  const item = normalizeArchivedEpisodeItem(
    typeof itemRaw === 'object' && itemRaw && !('episodeKey' in (itemRaw as object))
      ? { ...(itemRaw as object), episodeKey: params.input.episodeKey }
      : itemRaw
  );
  const bal = res.json.balanceMicros;
  return {
    item,
    balanceMicros:
      typeof bal === 'number' && Number.isFinite(bal) ? Math.max(0, Math.round(bal)) : undefined,
  };
}

export async function listArchivedEpisodesApi(params: {
  creditKey: string;
  apiBaseUrl?: string;
  fetchImpl?: NotesFetchLike;
}): Promise<ArchiveListResponse> {
  const key = requireCreditKeyForArchive(params.creditKey);
  const base = getNotesApiUrl(params.apiBaseUrl);
  const res = await fetchNotesJson(
    `${base}/archive/list`,
    { method: 'GET', creditKey: key },
    params.fetchImpl
  );
  if (!res.ok || !res.json) {
    throwForNotesError(res.status, res.json, "Couldn't load your archive right now.", res.retryAfterSec);
  }
  return normalizeArchiveListResponse(res.json);
}

export async function removeArchivedEpisodeApi(params: {
  creditKey: string;
  episodeKey: string;
  apiBaseUrl?: string;
  fetchImpl?: NotesFetchLike;
}): Promise<void> {
  const key = requireCreditKeyForArchive(params.creditKey);
  if (!isValidEpisodeKey(params.episodeKey)) {
    throw new NotesApiError('INVALID_INPUT', 'Invalid episode.');
  }
  const base = getNotesApiUrl(params.apiBaseUrl);
  const res = await fetchNotesJson(
    `${base}/archive/remove`,
    { method: 'POST', creditKey: key, body: JSON.stringify({ episodeKey: params.episodeKey }) },
    params.fetchImpl
  );
  if (!res.ok) {
    throwForNotesError(res.status, res.json, "Couldn't remove this episode right now.", res.retryAfterSec);
  }
}

export async function getArchiveDownloadUrlApi(params: {
  creditKey: string;
  episodeKey: string;
  apiBaseUrl?: string;
  fetchImpl?: NotesFetchLike;
}): Promise<{ url: string; expiresAtMs: number | null }> {
  const key = requireCreditKeyForArchive(params.creditKey);
  if (!isValidEpisodeKey(params.episodeKey)) {
    throw new NotesApiError('INVALID_INPUT', 'Invalid episode.');
  }
  const base = getNotesApiUrl(params.apiBaseUrl);
  const res = await fetchNotesJson(
    `${base}/archive/download-url`,
    { method: 'POST', creditKey: key, body: JSON.stringify({ episodeKey: params.episodeKey }) },
    params.fetchImpl
  );
  if (!res.ok || !res.json) {
    throwForNotesError(res.status, res.json, "Couldn't open this archived episode.", res.retryAfterSec);
  }
  const url = typeof res.json.url === 'string' ? res.json.url.trim() : '';
  if (!/^https:\/\//i.test(url)) {
    throw new NotesApiError('SERVER_ERROR', "Couldn't open this archived episode.");
  }
  const expiresInSec = res.json.expiresInSec;
  return {
    url,
    expiresAtMs:
      toEpochMs(res.json.expiresAtMs ?? res.json.expiresAt) ??
      (typeof expiresInSec === 'number' && Number.isFinite(expiresInSec)
        ? Date.now() + expiresInSec * 1000
        : null),
  };
}

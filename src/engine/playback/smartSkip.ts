/**
 * Smart Skip — Auto-Skip Ads & Sponsor Reads Engine (Pure TypeScript, zero RN/Expo imports).
 *
 * 3-Layer High-Precision Detection:
 *  1. AI-detected sponsor reads (`adSegments` piggybacked on Notes & Transcripts, confidence >= 0.75)
 *  2. Chapter markers clearly titled as Sponsor / Ad Break / Commercial / Mid-roll / Promo
 *  3. Conservative on-device transcript cue scanner ("brought to you by", "sponsored by",
 *     "use promo code", "% off your first", "dot com slash", closing on "back to the show")
 *
 * Never traps listeners who want to hear a promo code:
 *  - Tracks `dismissedKeys` per episode; tapping Undo or manually seeking backward into a
 *    segment dismisses its key so it won't re-skip.
 */

import { Chapter } from '../../models/types';

export type SmartSkipSource = 'ai' | 'chapter' | 'transcript';

export interface SmartSkipRawSegment {
  startSec: number;
  endSec: number;
  sponsor?: string;
  confidence?: number;
  source?: SmartSkipSource;
}

export interface SmartSkipSegment {
  key: string;
  startSec: number;
  endSec: number;
  sponsor?: string;
  confidence: number;
  source: SmartSkipSource;
}

export interface SmartSkipNotice {
  segmentKey: string;
  startSec: number;
  endSec: number;
  sponsor?: string;
  savedSec: number;
  atMs: number;
}

export interface SmartSkipDismissedRange {
  startSec: number;
  endSec: number;
}

export interface SmartSkipTranscriptCue {
  startSec: number;
  endSec: number;
  text: string;
}

export interface ResolvedEpisodeAdSegments {
  autoSkip: SmartSkipSegment[];
  possible: SmartSkipSegment[];
}

export interface SmartSkipShowRun {
  startSec: number;
  endSec: number;
}

const MIN_AD_SEC = 10;
const MAX_AD_SEC = 360;
/**
 * A possible ad only offers the Skip Ad button, never an automatic skip: it may be longer than an
 * automatic one (a DAI-aligned gap the server's cut had no ad for may run past 360 s).
 */
const MAX_POSSIBLE_AD_SEC = 900;
const MIN_TRANSCRIPT_AD_SEC = 15;
const MAX_TRANSCRIPT_AD_SEC = 240;
const MIN_AI_CONFIDENCE = 0.75;
/** Auto mode skips only segments at least this confident; weaker ones only offer a button. */
export const MIN_AUTO_SKIP_CONFIDENCE = MIN_AI_CONFIDENCE;
const STRONG_CHAPTER_CONFIDENCE = 0.92;
const WEAK_CHAPTER_CONFIDENCE = 0.6;
/** Ads closer than this are one break; a wider gap is content the listener should hear. */
const AD_MERGE_GAP_SEC = 0.5;
const MAX_SEGMENTS = 12;
/** Aligned full-track downloads on long shows (e.g. 3+ hours) can carry more than 12 breaks. */
const MAX_ALIGNED_SEGMENTS = 24;

const SOURCE_PRIORITY: Record<SmartSkipSource, number> = {
  ai: 3,
  chapter: 2,
  transcript: 1,
};

// A chapter title that is only an ad label, optionally followed by a sponsor name
// ("Ad Break", "Mid-roll Ad Break", "Sponsor: Squarespace", "A word from our sponsors").
const AD_ONLY_CHAPTER_RE =
  /^\s*(?:(?:a\s+)?(?:quick\s+)?(?:word|message)s?\s+from\s+(?:our\s+)?sponsors?|(?:pre|mid|post)-?roll(?:\s+ads?)?(?:\s+break)?|ads?(?:\s+(?:break|read|spot))?|advertisements?|commercial\s+break|sponsor(?:s|ed)?(?:\s+(?:break|read|segment|message|spot))?|paid\s+promotion)\s*(?:$|[:\-–—|(]\s*\S)/i;
const SPONSOR_CHAPTER_PREFIX_RE =
  /^\s*(?:\[ad\]|\(ad\)|ad\s*[:\-–—]|sponsor\s*[:\-–—]|promo\s*[:\-–—]|sponsored\s+by\b|brought\s+to\s+you\s+by\b)/i;
// Ad words inside a longer title: worth a Skip button, never an automatic skip.
// Bare "commercial" and "sponsorship" are ordinary topic words and do not match.
const WEAK_SPONSOR_CHAPTER_RE =
  /\b(sponsor(?:ed|s)?|advertisement|ad\s*break|ad\s*read|commercial\s*breaks?|mid-?roll|pre-?roll|post-?roll|paid\s*promotion|promo(?:tion)?\s*break|brought\s+to\s+you\s+by)\b/i;

function classifySponsorChapterTitle(title: string): number | null {
  if (AD_ONLY_CHAPTER_RE.test(title) || SPONSOR_CHAPTER_PREFIX_RE.test(title)) {
    return STRONG_CHAPTER_CONFIDENCE;
  }
  return WEAK_SPONSOR_CHAPTER_RE.test(title) ? WEAK_CHAPTER_CONFIDENCE : null;
}

const TRANSCRIPT_STRONG_START_RE =
  /\b(this\s+(?:episode|podcast|show)\s+is\s+(?:brought\s+to\s+you|sponsored)\s+by|today'?s\s+(?:episode|show)\s+is\s+(?:brought\s+to\s+you|sponsored)\s+by|brought\s+to\s+you\s+by|sponsored\s+by|(?:a\s+)?quick\s+(?:word|message)\s+from\s+our\s+sponsor|word\s+from\s+our\s+sponsor|support\s+for\s+(?:this\s+)?(?:show|podcast|episode)\s+comes\s+from|let'?s\s+take\s+a\s+quick\s+(?:ad\s+)?break\s+for\s+our\s+sponsor)\b/i;

const TRANSCRIPT_CTA_RE =
  /\b(use\s+(?:promo\s+|offer\s+|discount\s+)?code\b|promo\s+code\b|(?:\d+|ten|fifteen|twenty|twenty[- ]five|thirty|forty|fifty)\s*(?:%|percent)\s+off\s+(?:your\s+first|at\b)|(?:visit|go\s+to|head\s+(?:over\s+)?to)\s+[a-z0-9][a-z0-9 .-]{1,36}\s*(?:dot\s+com\s+slash|\.com\/)|link\s+in\s+the\s+show\s+notes\s+to\s+(?:save|get)|free\s+trial\s+at\s+[a-z0-9]|thanks?\s+(?:again\s+)?to\s+[a-z0-9][a-z0-9 .&-]{1,36}\s+for\s+sponsoring)\b/i;

const TRANSCRIPT_AD_END_RE =
  /\b((?:now\s+)?back\s+to\s+the\s+(?:show|episode|interview|conversation|podcast)|welcome\s+back\s+to\s+(?:the\s+)?(?:show|episode|podcast)|let'?s\s+get\s+back\s+to\s+(?:the\s+|our\s+)?(?:show|episode|conversation|interview)|and\s+now\s+back\s+to)\b/i;

const SPONSOR_NAME_RE =
  /\b(?:brought\s+to\s+you\s+by|sponsored\s+by|support\s+for\s+(?:this\s+)?(?:show|podcast|episode)\s+comes\s+from)\s+([A-Z][A-Za-z0-9&'.-]+(?:\s+[A-Z0-9][A-Za-z0-9&'.-]+){0,2})/;

export function makeSmartSkipSegmentKey(startSec: number, endSec: number): string {
  return `ad_${Math.round(startSec)}_${Math.round(endSec)}`;
}

function cleanSponsorName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw
    .replace(/^(?:sponsor(?:ed\s+by)?|ad(?:\s+break|\s+read)?|promo|commercial)\s*[:\-–—]?\s*/i, '')
    .replace(/[.,;:!?]+$/, '')
    .trim();
  if (cleaned.length < 2 || cleaned.length > 48) return undefined;
  return cleaned;
}

function extractSponsorFromText(text: string): string | undefined {
  const m = text.match(SPONSOR_NAME_RE);
  if (!m?.[1]) return undefined;
  return cleanSponsorName(m[1]);
}

function clampSegmentBounds(
  startSec: number,
  endSec: number,
  durationSec: number,
  minDur = MIN_AD_SEC,
  maxDur = MAX_AD_SEC,
  quantumSec = 0.1
): { startSec: number; endSec: number } | null {
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec)) return null;
  const maxBound = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : Number.POSITIVE_INFINITY;
  const s = Math.max(0, Math.min(maxBound, startSec));
  const e = Math.max(0, Math.min(maxBound, endSec));
  const dur = e - s;
  if (dur < minDur || dur > maxDur) return null;
  // Chapter bounds are the file's own milliseconds; rounding to 0.1 s could start a skip up to
  // 50 ms before a chapter's exact start.
  const quantum = Math.round(1 / quantumSec);
  return {
    startSec: Math.round(s * quantum) / quantum,
    endSec: Math.round(e * quantum) / quantum,
  };
}

/** Chapter segments keep millisecond bounds; every other source stays on the 0.1 s grid. */
function boundsQuantumSec(source: SmartSkipSource | undefined): number {
  return source === 'chapter' ? 0.001 : 0.1;
}

/**
 * A chapter's own end, when it has one, never reaches past the next chapter: what lies between
 * them (an ID3 CHAP may end before the next begins) is show, not ad.
 */
function sponsorChapterEndSec(chapter: Chapter, nextStartSec: number | undefined): number | undefined {
  const endMs = chapter.endMs;
  if (typeof endMs !== 'number' || !Number.isFinite(endMs) || endMs <= chapter.startMs) return nextStartSec;
  return nextStartSec === undefined ? endMs / 1000 : Math.min(endMs / 1000, nextStartSec);
}

/**
 * Layer 2: Detects sponsor / commercial chapters from Podlove, Podcasting 2.0, ID3 or show-notes chapters.
 */
export function detectSponsorChapters(
  chapters: Chapter[],
  durationSec: number
): SmartSkipSegment[] {
  if (!Array.isArray(chapters) || chapters.length === 0) return [];
  const sorted = [...chapters].sort((a, b) => a.startMs - b.startMs);
  const out: SmartSkipSegment[] = [];

  for (let i = 0; i < sorted.length; i++) {
    const ch = sorted[i];
    const title = (ch.title || '').trim();
    if (!title) continue;
    const confidence = classifySponsorChapterTitle(title);
    if (confidence === null) continue;

    const startSec = ch.startMs / 1000;
    const nextStartSec = i + 1 < sorted.length ? sorted[i + 1].startMs / 1000 : undefined;
    const endSec =
      sponsorChapterEndSec(ch, nextStartSec) ?? (durationSec > startSec ? durationSec : startSec + 60);

    const bounds = clampSegmentBounds(startSec, endSec, durationSec, MIN_AD_SEC, MAX_AD_SEC, 0.001);
    if (!bounds) continue;

    const sponsor = cleanSponsorName(title);
    out.push({
      key: makeSmartSkipSegmentKey(bounds.startSec, bounds.endSec),
      startSec: bounds.startSec,
      endSec: bounds.endSec,
      sponsor,
      confidence,
      source: 'chapter',
    });
  }

  return out;
}

/**
 * Layer 3: High-precision on-device transcript sponsor-read detector.
 * Requires either an explicit sponsor intro phrase OR 2+ promo-code/CTA cues within 45s.
 */
export function detectSponsorTranscriptSegments(
  transcript: SmartSkipTranscriptCue[],
  durationSec: number
): SmartSkipSegment[] {
  if (!Array.isArray(transcript) || transcript.length === 0) return [];
  const cues = [...transcript]
    .filter((c) => Number.isFinite(c.startSec) && typeof c.text === 'string' && c.text.trim().length > 0)
    .sort((a, b) => a.startSec - b.startSec);

  const out: SmartSkipSegment[] = [];
  let inAd = false;
  let adStartSec = 0;
  let lastSignalEndSec = 0;
  let adSponsor: string | undefined;
  let pendingCtaCue: { startSec: number; endSec: number; sponsor?: string } | null = null;

  const finalizeSpan = (endSec: number) => {
    const clampedEnd = Math.min(endSec, adStartSec + MAX_TRANSCRIPT_AD_SEC);
    const bounds = clampSegmentBounds(
      adStartSec,
      clampedEnd,
      durationSec,
      MIN_TRANSCRIPT_AD_SEC,
      MAX_TRANSCRIPT_AD_SEC
    );
    if (bounds) {
      out.push({
        key: makeSmartSkipSegmentKey(bounds.startSec, bounds.endSec),
        startSec: bounds.startSec,
        endSec: bounds.endSec,
        sponsor: adSponsor,
        confidence: 0.82,
        source: 'transcript',
      });
    }
    inAd = false;
    adStartSec = 0;
    lastSignalEndSec = 0;
    adSponsor = undefined;
  };

  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    const text = cue.text;
    const cueEnd =
      Number.isFinite(cue.endSec) && cue.endSec > cue.startSec
        ? cue.endSec
        : cue.startSec + 4;

    const isStrongStart = TRANSCRIPT_STRONG_START_RE.test(text);
    const isCta = TRANSCRIPT_CTA_RE.test(text);
    const isEnd = TRANSCRIPT_AD_END_RE.test(text);

    if (!inAd) {
      if (isStrongStart) {
        inAd = true;
        adStartSec = pendingCtaCue && cue.startSec - pendingCtaCue.startSec <= 15
          ? pendingCtaCue.startSec
          : cue.startSec;
        lastSignalEndSec = cueEnd;
        adSponsor = extractSponsorFromText(text) ?? pendingCtaCue?.sponsor;
        pendingCtaCue = null;
      } else if (isCta) {
        if (pendingCtaCue && cue.startSec - pendingCtaCue.startSec <= 45) {
          inAd = true;
          adStartSec = pendingCtaCue.startSec;
          lastSignalEndSec = cueEnd;
          adSponsor = pendingCtaCue.sponsor ?? extractSponsorFromText(text);
          pendingCtaCue = null;
        } else {
          pendingCtaCue = {
            startSec: cue.startSec,
            endSec: cueEnd,
            sponsor: extractSponsorFromText(text),
          };
        }
      } else if (pendingCtaCue && cue.startSec - pendingCtaCue.startSec > 45) {
        pendingCtaCue = null;
      }
      continue;
    }

    // Currently inside an open sponsor read span
    if (isEnd) {
      finalizeSpan(cue.startSec);
      continue;
    }

    if (cue.startSec - adStartSec >= MAX_TRANSCRIPT_AD_SEC) {
      finalizeSpan(Math.min(lastSignalEndSec + 6, adStartSec + MAX_TRANSCRIPT_AD_SEC));
      continue;
    }

    if (isStrongStart || isCta) {
      lastSignalEndSec = cueEnd;
      if (!adSponsor) {
        adSponsor = extractSponsorFromText(text);
      }
      continue;
    }

    // Allow natural narrative sentences inside a sponsor read for up to 35s past the last ad signal
    if (cue.startSec - lastSignalEndSec > 35) {
      finalizeSpan(lastSignalEndSec + 6);
    }
  }

  if (inAd) {
    finalizeSpan(lastSignalEndSec + 6);
  }

  return out;
}

/**
 * A weak range joined to a strong one would inherit its auto-skip confidence, so a sure ad
 * chapter next to an unsure one would auto-skip both. Same-source ranges on different sides
 * of the auto-skip threshold stay separate.
 */
function splitsAutoSkipRange(prev: SmartSkipSegment, seg: SmartSkipSegment): boolean {
  if (prev.source !== seg.source) return false;
  const prevAutoSkips = prev.confidence >= MIN_AUTO_SKIP_CONFIDENCE;
  const segAutoSkips = seg.confidence >= MIN_AUTO_SKIP_CONFIDENCE;
  return prevAutoSkips !== segAutoSkips;
}

function mergeOverlappingSegment(prev: SmartSkipSegment, seg: SmartSkipSegment): void {
  const prevPriority = SOURCE_PRIORITY[prev.source];
  const segPriority = SOURCE_PRIORITY[seg.source];
  if (prevPriority !== segPriority) {
    // A precise AI boundary must never widen to a loose chapter range (and vice versa).
    const winner = prevPriority > segPriority ? prev : seg;
    const loser = winner === prev ? seg : prev;
    Object.assign(prev, { ...winner, sponsor: winner.sponsor || loser.sponsor });
    return;
  }
  const prevWins = prev.confidence >= seg.confidence;
  const nextStart = Math.min(prev.startSec, seg.startSec);
  const nextEnd = Math.min(nextStart + MAX_AD_SEC, Math.max(prev.endSec, seg.endSec));
  prev.startSec = nextStart;
  prev.endSec = nextEnd;
  prev.key = makeSmartSkipSegmentKey(nextStart, nextEnd);
  prev.confidence = Math.max(prev.confidence, seg.confidence);
  prev.sponsor = prevWins ? prev.sponsor || seg.sponsor : seg.sponsor || prev.sponsor;
}

function segmentsOverlap(
  a: Pick<SmartSkipSegment, 'startSec' | 'endSec'>,
  b: Pick<SmartSkipSegment, 'startSec' | 'endSec'>
): boolean {
  return a.startSec < b.endSec && b.startSec < a.endSec;
}

/**
 * Show (non-ad) chapters as spans the adjacent-ad merges must never bridge: a gap between two ad
 * segments that holds one is show the listener should hear, so the segments stay separate.
 */
function chapterShowRuns(chapters: Chapter[] | undefined, openEndSec: number): SmartSkipShowRun[] {
  if (!Array.isArray(chapters) || chapters.length === 0) return [];
  const sorted = [...chapters].sort((a, b) => a.startMs - b.startMs);
  const runs: SmartSkipShowRun[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const ch = sorted[i];
    if (classifySponsorChapterTitle((ch.title || '').trim()) === STRONG_CHAPTER_CONFIDENCE) continue;
    const nextStartSec = i + 1 < sorted.length ? sorted[i + 1].startMs / 1000 : undefined;
    runs.push({
      startSec: ch.startMs / 1000,
      endSec: sponsorChapterEndSec(ch, nextStartSec) ?? openEndSec,
    });
  }
  return runs;
}

// Sort and coalesce once so a long chapter list never rescans every earlier show run per gap.
function indexShowRuns(runs: SmartSkipShowRun[]): SmartSkipShowRun[] {
  const index: SmartSkipShowRun[] = [];
  for (const run of runs.sort((a, b) => a.startSec - b.startSec)) {
    if (!(run.endSec > run.startSec)) continue;
    const last = index[index.length - 1];
    if (last && run.startSec <= last.endSec) last.endSec = Math.max(last.endSec, run.endSec);
    else index.push({ ...run });
  }
  return index;
}

function keepGap(
  prev: SmartSkipSegment, next: SmartSkipSegment, runs: readonly SmartSkipShowRun[]
): boolean {
  if (next.startSec <= prev.endSec) return false;
  // An explicit chapter end can leave show audio without a marker of its own.
  if (prev.source === 'chapter' && next.source === 'chapter') return true;
  let lo = 0, hi = runs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (runs[mid].endSec <= prev.endSec) lo = mid + 1;
    else hi = mid;
  }
  return lo < runs.length && runs[lo].startSec < next.startSec;
}

// Older Notes answers round to whole seconds and join spots up to two seconds apart.
// When both outer bounds match a chain of strong sponsors, use its exact pieces instead.
// Each step spans at least MIN_AD_SEC and a candidate spans at most MAX_AD_SEC.
function joinedChapterBreaks(sponsors: SmartSkipSegment[]) {
  const starts = new Map<number, number>();
  sponsors.forEach((s, i) => starts.set(Math.round(s.startSec), i));
  return (span: SmartSkipShowRun) => {
    const first = starts.get(span.startSec);
    if (first === undefined) return false;
    let gap = false;
    for (let i = first; i < sponsors.length; i++) {
      const spot = sponsors[i];
      if (spot.confidence < MIN_AUTO_SKIP_CONFIDENCE || Math.round(spot.endSec) > span.endSec) break;
      if (i > first) {
        const prev = sponsors[i - 1];
        if (Math.round(spot.startSec) > Math.round(prev.endSec) + 2) break;
        gap ||= spot.startSec > prev.endSec;
        if (gap && Math.round(spot.endSec) === span.endSec) return true;
      }
    }
    return false;
  };
}

// The cap counts breaks. Protecting a sliver of show within one break must not evict a later ad.
function limitBreaks(spans: SmartSkipSegment[], limit: number, mergeGapSec: number) {
  let count = 0;
  let start = 0;
  for (let i = 0; i < spans.length; i++) {
    const prev = spans[i - 1], next = spans[i];
    if (!prev || prev.source !== 'chapter' || next.source !== 'chapter' ||
      next.startSec > prev.endSec + mergeGapSec || next.endSec - start > MAX_AD_SEC ||
      splitsAutoSkipRange(prev, next)) {
      if (++count > limit) return spans.slice(0, i);
      start = next.startSec;
    }
  }
  return spans;
}

function normalizePossibleSegments(
  possibleAiSegments: SmartSkipRawSegment[] | undefined,
  durationSec: number,
  protectedShowRuns: readonly SmartSkipShowRun[],
  mergeGapSec = AD_MERGE_GAP_SEC
): SmartSkipSegment[] {
  if (!Array.isArray(possibleAiSegments) || possibleAiSegments.length === 0) return [];
  const candidates: SmartSkipSegment[] = [];
  for (const seg of possibleAiSegments) {
    const conf = typeof seg.confidence === 'number' ? seg.confidence : WEAK_CHAPTER_CONFIDENCE;
    if (!Number.isFinite(conf) || conf <= 0) continue;
    const source: SmartSkipSource = seg.source ?? 'ai';
    const bounds = clampSegmentBounds(
      seg.startSec,
      seg.endSec,
      durationSec,
      MIN_AD_SEC,
      MAX_POSSIBLE_AD_SEC,
      boundsQuantumSec(source)
    );
    if (!bounds) continue;
    candidates.push({
      key: makeSmartSkipSegmentKey(bounds.startSec, bounds.endSec),
      startSec: bounds.startSec,
      endSec: bounds.endSec,
      sponsor: cleanSponsorName(seg.sponsor),
      confidence: Math.min(1, Math.max(0, conf)),
      source,
    });
  }
  if (candidates.length === 0) return [];

  candidates.sort((a, b) => a.startSec - b.startSec || b.confidence - a.confidence);

  const merged: SmartSkipSegment[] = [];
  for (const seg of candidates) {
    const prev = merged[merged.length - 1];
    if (
      !prev ||
      seg.startSec > prev.endSec + mergeGapSec ||
      keepGap(prev, seg, protectedShowRuns)
    ) {
      merged.push({ ...seg });
      continue;
    }
    const prevWins = prev.confidence >= seg.confidence;
    const nextStart = Math.min(prev.startSec, seg.startSec);
    const nextEnd = Math.min(nextStart + MAX_POSSIBLE_AD_SEC, Math.max(prev.endSec, seg.endSec));
    prev.startSec = nextStart;
    prev.endSec = nextEnd;
    prev.key = makeSmartSkipSegmentKey(nextStart, nextEnd);
    prev.confidence = Math.max(prev.confidence, seg.confidence);
    prev.sponsor = prevWins ? prev.sponsor || seg.sponsor : seg.sponsor || prev.sponsor;
  }
  return merged;
}

function subtractConfirmedSegments(
  span: SmartSkipSegment,
  confirmed: readonly SmartSkipSegment[]
): SmartSkipSegment[] {
  let pieces: { startSec: number; endSec: number }[] = [
    { startSec: span.startSec, endSec: span.endSec },
  ];

  for (const cut of confirmed) {
    if (cut.endSec <= span.startSec || cut.startSec >= span.endSec) continue;
    const nextPieces: { startSec: number; endSec: number }[] = [];
    for (const piece of pieces) {
      if (cut.endSec <= piece.startSec || cut.startSec >= piece.endSec) {
        nextPieces.push(piece);
        continue;
      }
      if (cut.startSec > piece.startSec) {
        nextPieces.push({ startSec: piece.startSec, endSec: cut.startSec });
      }
      if (cut.endSec < piece.endSec) {
        nextPieces.push({ startSec: cut.endSec, endSec: piece.endSec });
      }
    }
    pieces = nextPieces;
    if (pieces.length === 0) break;
  }

  const out: SmartSkipSegment[] = [];
  // Already normalized. Either endpoint of a mixed span can come from a chapter.
  const quantum = 1000;
  for (const piece of pieces) {
    const startSec = Math.round(piece.startSec * quantum) / quantum;
    const endSec = Math.round(piece.endSec * quantum) / quantum;
    if (Math.round(endSec * quantum) - Math.round(startSec * quantum) < MIN_AD_SEC * quantum) continue;
    out.push({
      key: makeSmartSkipSegmentKey(startSec, endSec),
      startSec,
      endSec,
      sponsor: span.sponsor,
      confidence: span.confidence,
      source: span.source,
    });
  }
  return out;
}

/**
 * Merges and deduplicates AI, chapter, and transcript ad segments cleanly.
 * Overlapping segments from different sources keep the bounds of the higher-priority source
 * (`ai > chapter > transcript`); only segments from the same source are joined.
 *
 * `possibleAiSegments` are never placed in `autoSkip`, suppress overlapping transcript-scanner
 * hits, and are trimmed/split against confirmed `autoSkip` segments (keeping pieces >= 10s).
 */
export function resolveEpisodeAdSegments(params: {
  aiSegments?: SmartSkipRawSegment[];
  possibleAiSegments?: SmartSkipRawSegment[];
  chapters?: Chapter[];
  transcript?: SmartSkipTranscriptCue[];
  /** Bound for AI and transcript ad times; 0 when unknown (unbounded). */
  durationSec: number;
  /** Where an open last sponsor chapter ends; defaults to `durationSec`. */
  chapterEndSec?: number;
  /** Maximum breaks kept per bucket (`autoSkip` and `possible`); defaults to `MAX_SEGMENTS` (12). */
  maxSegments?: number;
  /** Verified continuous show spans that adjacent-ad merges must never bridge across. */
  protectedShowRuns?: readonly SmartSkipShowRun[];
  /** Adjacent-segment join tolerance (defaults to `AD_MERGE_GAP_SEC = 2`; aligned files pass `0` to preserve positive editorial gaps). */
  mergeGapSec?: number;
}): ResolvedEpisodeAdSegments {
  const { aiSegments, possibleAiSegments, chapters, transcript, durationSec, protectedShowRuns } = params;
  const maxSegments = params.maxSegments ?? MAX_SEGMENTS;
  const mergeGapSec = params.mergeGapSec ?? AD_MERGE_GAP_SEC;
  const chapterEndSec = params.chapterEndSec ?? durationSec;
  // Verified show runs (DAI v2) plus the feed's own non-ad chapters: a merge gap that holds either
  // is show audio, never one break.
  const protectedRuns = indexShowRuns([
    ...(protectedShowRuns ?? []),
    ...chapterShowRuns(chapters, chapterEndSec),
  ]);
  const sponsors = detectSponsorChapters(chapters ?? [], chapterEndSec);
  const joined = joinedChapterBreaks(sponsors);
  const rawPossible = normalizePossibleSegments(possibleAiSegments, durationSec, protectedRuns, mergeGapSec);
  const candidates: SmartSkipSegment[] = [];

  if (Array.isArray(aiSegments)) {
    for (const seg of aiSegments) {
      const conf = typeof seg.confidence === 'number' ? seg.confidence : 0.9;
      if (!Number.isFinite(conf) || conf < MIN_AI_CONFIDENCE) continue;
      const bounds = clampSegmentBounds(seg.startSec, seg.endSec, durationSec);
      if (!bounds || joined(bounds)) continue;
      const source: SmartSkipSource = seg.source ?? 'ai';
      candidates.push({
        key: makeSmartSkipSegmentKey(bounds.startSec, bounds.endSec),
        startSec: bounds.startSec,
        endSec: bounds.endSec,
        sponsor: cleanSponsorName(seg.sponsor),
        confidence: Math.min(1, Math.max(0, conf)),
        source,
      });
    }
  }

  candidates.push(...sponsors);

  // Run on-device transcript scanner as fallback (or to catch segments missed when no AI segments exist)
  if (Array.isArray(transcript) && transcript.length > 0 && candidates.length === 0) {
    const transcriptSegments = detectSponsorTranscriptSegments(transcript, durationSec);
    for (const seg of transcriptSegments) {
      if (rawPossible.some((p) => segmentsOverlap(seg, p))) continue;
      candidates.push(seg);
    }
  }

  let autoSkip: SmartSkipSegment[] = [];
  if (candidates.length > 0) {
    candidates.sort(
      (a, b) =>
        a.startSec - b.startSec ||
        SOURCE_PRIORITY[b.source] - SOURCE_PRIORITY[a.source] ||
        b.confidence - a.confidence
    );

    const merged: SmartSkipSegment[] = [];
    for (const seg of candidates) {
      const prev = merged[merged.length - 1];
      if (
        !prev ||
        seg.startSec > prev.endSec + mergeGapSec ||
        splitsAutoSkipRange(prev, seg) ||
        keepGap(prev, seg, protectedRuns)
      ) {
        merged.push({ ...seg });
        continue;
      }
      mergeOverlappingSegment(prev, seg);
    }
    autoSkip = limitBreaks(merged, maxSegments, mergeGapSec);
  }

  if (rawPossible.length === 0) {
    return { autoSkip, possible: [] };
  }

  const confirmedAutoSkip = autoSkip.filter((seg) => seg.confidence >= MIN_AUTO_SKIP_CONFIDENCE);
  const possible: SmartSkipSegment[] = [];
  for (const span of rawPossible) {
    possible.push(...subtractConfirmedSegments(span, confirmedAutoSkip));
  }

  return {
    autoSkip,
    possible: limitBreaks(possible, maxSegments, mergeGapSec),
  };
}

/**
 * Returns true if `seg` matches a dismissed key OR overlaps any dismissed time range
 * (so updated AI timestamps arriving after Undo / rewind still remain dismissed).
 */
export function isSmartSkipSegmentDismissed(
  seg: Pick<SmartSkipSegment, 'key' | 'startSec' | 'endSec'>,
  dismissedKeys: ReadonlySet<string>,
  dismissedRanges?: readonly SmartSkipDismissedRange[]
): boolean {
  if (dismissedKeys.has(seg.key)) return true;
  if (!dismissedRanges || dismissedRanges.length === 0) return false;
  for (const r of dismissedRanges) {
    if (!Number.isFinite(r.startSec) || !Number.isFinite(r.endSec)) continue;
    const overlapStart = Math.max(seg.startSec, r.startSec);
    const overlapEnd = Math.min(seg.endSec, r.endSec);
    if (overlapEnd - overlapStart >= 1) {
      return true;
    }
  }
  return false;
}

const NO_KEYS: ReadonlySet<string> = new Set();

/** A skip must leave at least this much of an ad to be worth taking (and taking again). */
const MIN_SKIP_REMAINING_SEC = 2;

/**
 * Whether auto-skip already took this ad to its end. A range it skipped that stops short of the
 * ad's end (the first minutes' ad, extended by the final) leaves the rest to skip.
 */
function wasAutoSkippedToEnd(seg: SmartSkipSegment, autoSkippedRanges: readonly SmartSkipDismissedRange[]): boolean {
  return autoSkippedRanges.some(
    (r) => r.endSec >= seg.endSec - MIN_SKIP_REMAINING_SEC && isSmartSkipSegmentDismissed(seg, NO_KEYS, [r])
  );
}

/**
 * Returns the active sponsor segment to skip if `positionSec` is inside an un-dismissed
 * segment with at least 2 seconds remaining. `dismissedRanges` (dismissed, rewound into) keep
 * an overlapping ad; `autoSkippedRanges` keep it only when the skip reached its end.
 */
export function findSmartSkipTarget(
  positionSec: number,
  segments: SmartSkipSegment[],
  dismissedKeys: ReadonlySet<string>,
  dismissedRanges?: readonly SmartSkipDismissedRange[],
  autoSkippedRanges: readonly SmartSkipDismissedRange[] = []
): SmartSkipSegment | null {
  if (!Number.isFinite(positionSec) || segments.length === 0) return null;
  for (const seg of segments) {
    if (seg.confidence < MIN_AUTO_SKIP_CONFIDENCE) continue;
    if (isSmartSkipSegmentDismissed(seg, dismissedKeys, dismissedRanges)) continue;
    if (wasAutoSkippedToEnd(seg, autoSkippedRanges)) continue;
    if (positionSec >= seg.startSec && positionSec < seg.endSec - MIN_SKIP_REMAINING_SEC) {
      return seg;
    }
  }
  return null;
}

/**
 * An ad auto-skip would take at `positionSec` that the listener rewound into: auto-skip leaves
 * it to them, so auto mode offers its Skip Ad button, until they skip or dismiss it.
 */
export function findRewoundAdSegment(
  positionSec: number,
  segments: SmartSkipSegment[],
  rewoundRanges: readonly SmartSkipDismissedRange[],
  dismissedKeys: ReadonlySet<string>,
  dismissedRanges: readonly SmartSkipDismissedRange[]
): SmartSkipSegment | null {
  if (rewoundRanges.length === 0) return null;
  const seg = findActiveManualAdSegment(positionSec, segments);
  if (!seg || !isSmartSkipSegmentDismissed(seg, NO_KEYS, rewoundRanges)) return null;
  return isSmartSkipSegmentDismissed(seg, dismissedKeys, dismissedRanges) ? null : seg;
}

/**
 * Finds any ad segment containing `positionSec` (used when a user seeks backward into an ad,
 * so auto-skip never loop-skips them out of a promo code).
 */
export function findContainingAdSegment(
  positionSec: number,
  segments: SmartSkipSegment[]
): SmartSkipSegment | null {
  if (!Number.isFinite(positionSec) || segments.length === 0) return null;
  for (const seg of segments) {
    if (positionSec >= seg.startSec && positionSec < seg.endSec) {
      return seg;
    }
  }
  return null;
}

/**
 * Returns the active ad segment for Manual Smart Skip mode when at least 1 second
 * remains in the ad read (so the floating "Skip Ad" button hides cleanly as playback exits).
 */
export function findActiveManualAdSegment(
  positionSec: number,
  segments: SmartSkipSegment[]
): SmartSkipSegment | null {
  if (!Number.isFinite(positionSec) || segments.length === 0) return null;
  for (const seg of segments) {
    if (positionSec >= seg.startSec && positionSec < seg.endSec - 1) {
      return seg;
    }
  }
  return null;
}

/**
 * Compact duration formatter for Smart Skip pills/buttons ("45s", "1m 15s", "2m").
 */
export function formatAdDurationShort(seconds: number): string {
  const s = Math.max(1, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return rem === 0 ? `${mins}m` : `${mins}m ${rem}s`;
}

/**
 * Exact (audio-hash) ad segments describe one specific file. They apply only while that local
 * file plays; a stream can carry different dynamically inserted ads.
 */
export function resolveExactAudioHash(params: {
  hashByEpisodeId?: string;
  hashByEpisodeKey?: string;
  playingLocalFile: boolean;
}): string | undefined {
  if (!params.playingLocalFile) return undefined;
  return params.hashByEpisodeId || params.hashByEpisodeKey;
}

/** The aligned maps' key: an episode and its file's content (two episodes may share one file). */
export const alignedFileKey = (episodeKey: string, contentHash: string) => `${episodeKey}|${contentHash}`;

function hasEpisodePrefix(map: Readonly<Record<string, unknown>> | undefined, prefix: string): boolean {
  if (!map) return false;
  for (const key in map) {
    if (Object.prototype.hasOwnProperty.call(map, key) && key.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

export type DownloadDaiState = 'known' | 'pending' | 'divergent';

/**
 * Classifies a playing download's DAI alignment state (Round 1 Astra F4; Round 2 Astra F6, F7, Carbon F1):
 * - `'known'`: streaming, or local download with loaded alignment rows and no conflicting/divergent verdict.
 * - `'pending'`: local download whose alignment rows have not loaded yet (`alignmentsLoaded === false`)
 *   OR whose `contentHash` is unresolved while ANY persisted alignment row (aligned or divergent)
 *   exists for `episodeKey`. Blocks server-derived fallback times, transcript auto-skips, sampled-hash
 *   exact matches, and feed sponsor chapters, without demoting file-exact embedded chapters.
 * - `'divergent'`: local download proven by alignment to be a different cut than the server's.
 */
export function resolveDownloadDaiState(params: {
  episodeKey: string;
  contentHash?: string;
  playingLocalFile: boolean;
  divergentFiles: Readonly<Record<string, true>>;
  alignedAdSegmentsByFile?: Readonly<Record<string, unknown>>;
  alignedVersionByFile?: Readonly<Record<string, number>>;
  alignmentsLoaded?: boolean;
}): DownloadDaiState {
  if (!params.playingLocalFile) return 'known';
  if (params.alignmentsLoaded === false) return 'pending';
  if (params.contentHash) {
    return params.divergentFiles[alignedFileKey(params.episodeKey, params.contentHash)] ? 'divergent' : 'known';
  }
  const prefix = `${params.episodeKey}|`;
  return hasEpisodePrefix(params.divergentFiles, prefix) ||
    hasEpisodePrefix(params.alignedAdSegmentsByFile, prefix) ||
    hasEpisodePrefix(params.alignedVersionByFile, prefix)
    ? 'pending'
    : 'known';
}

/**
 * Whether a playing download must withhold server-derived fallback and sampled-hash auto-skips
 * (`resolveDownloadDaiState(params) !== 'known'`).
 */
export function isPlayingDownloadDivergent(params: {
  episodeKey: string;
  contentHash?: string;
  playingLocalFile: boolean;
  divergentFiles: Readonly<Record<string, true>>;
  alignedAdSegmentsByFile?: Readonly<Record<string, unknown>>;
  alignedVersionByFile?: Readonly<Record<string, number>>;
  alignmentsLoaded?: boolean;
}): boolean {
  return resolveDownloadDaiState(params) !== 'known';
}

/** A download's content hash, as found for the download made at `downloadedAt`. */
export interface DownloadContentHash {
  contentHash: string;
  downloadedAt?: number;
}

/**
 * A DAI-aligned download's ad times (ADR-049) are kept by its file's content hash: they apply only
 * while that very download plays (the hash was found for it, not for one it replaced), never a stream.
 */
export function resolveAlignedContentHash(params: {
  noted?: DownloadContentHash;
  downloadedAt?: number;
  playingLocalFile: boolean;
}): string | undefined {
  const { noted } = params;
  return params.playingLocalFile && noted && noted.downloadedAt === params.downloadedAt ? noted.contentHash : undefined;
}

/**
 * An aligned file's ad times with the episode's sponsor chapters. Chapters are on the publisher's
 * own timeline, never moved by the alignment, so on an aligned download they offer the Skip Ad
 * button only: alignment finding no ad never proves the file ad-free (review round 1, Astra F16),
 * and a chapter never auto-skips over show the alignment placed (review round 2, Carbon F1, Astra
 * F7). A chapter the alignment's spans touch is dropped: joined to the alignment's button it would
 * widen it, and past an auto-skip it would offer a button over the show the skip lands on (final
 * check, Carbon F4). When v2 full-track alignment supplies `verifiedShowRuns`, any chapter falling
 * on verified show audio is suppressed too (Revision 2 / F14).
 */
export function resolveAlignedAdSegments(params: {
  adSegments: SmartSkipRawSegment[];
  possibleAdSegments?: SmartSkipRawSegment[];
  verifiedShowRuns?: readonly SmartSkipShowRun[];
  chapters?: Chapter[];
  durationSec: number;
  chapterEndSec?: number;
}): ResolvedEpisodeAdSegments {
  const aligned = [...params.adSegments, ...(params.possibleAdSegments ?? [])];
  const verifiedShowRuns = params.verifiedShowRuns;
  const chapters = chapterButtons(params.chapters, params.chapterEndSec ?? params.durationSec).filter(
    (chapter) =>
      !aligned.some((span) => wouldJoin(chapter, span)) &&
      !(verifiedShowRuns && verifiedShowRuns.some((run) => segmentsOverlap(chapter, run)))
  );
  return resolveEpisodeAdSegments({
    aiSegments: params.adSegments.length > 0 ? params.adSegments : undefined,
    possibleAiSegments: [...(params.possibleAdSegments ?? []), ...chapters],
    durationSec: params.durationSec,
    maxSegments: MAX_ALIGNED_SEGMENTS,
    protectedShowRuns: verifiedShowRuns,
    // Aligned outputs are already finalized at 0.1 s precision; never bridge positive gaps
    // (such as short editorial speech between two matched spots; Round 2, Astra F4).
    mergeGapSec: 0,
  });
}

/** Two spans that overlap, or lie close enough for the merge to join them. */
const wouldJoin = (a: SmartSkipRawSegment, b: SmartSkipRawSegment) =>
  a.startSec <= b.endSec + AD_MERGE_GAP_SEC && b.startSec <= a.endSec + AD_MERGE_GAP_SEC;

/**
 * Whether a sampled-hash exact match answers for the playing file: never when the file was aligned
 * (its own times win) or found to be another cut (two cuts of one size can share the sampled
 * bytes; final check, Carbon F2).
 */
export function exactMatchApplies(params: { hasExact: boolean; aligned: boolean; divergent: boolean }): boolean {
  return params.hasExact && !params.aligned && !params.divergent;
}

/** Sponsor chapters as Skip Ad buttons only: for a file whose ads do not follow the publisher's timeline. */
function chapterButtons(chapters: Chapter[] | undefined, chapterEndSec: number): SmartSkipRawSegment[] {
  if (!Array.isArray(chapters)) return [];
  return detectSponsorChapters(chapters, chapterEndSec).map((c) => ({
    startSec: c.startSec,
    endSec: c.endSec,
    confidence: WEAK_CHAPTER_CONFIDENCE,
    source: 'chapter' as const,
  }));
}

/** Both lengths known and different: the playing file is another cut (a DAI variant). */
const isOtherCut = (playingSec: number | null | undefined, sourceSec: number | null | undefined) =>
  Number(playingSec) > 0 && Number(sourceSec) > 0 && !doesEpisodeAdDurationMatch(playingSec, sourceSec);

/** Max duration difference (seconds) for episode-level fallback ad times to auto-skip. */
export const EPISODE_AD_DURATION_TOLERANCE_SEC = 2;

/**
 * Episode-level (fallback) ad timestamps were detected on one cut of an episode. Auto-skip
 * may use them only when the playing file's measured length is known and within 2 s of that
 * cut's `durationSec`. Unknown stream/file length or unknown source length counts as not
 * matching so those segments appear only as the manual "Skip Ad" button.
 */
export function doesEpisodeAdDurationMatch(
  playingDurationSec: number | undefined | null,
  sourceDurationSec: number | undefined | null,
  toleranceSec = EPISODE_AD_DURATION_TOLERANCE_SEC
): boolean {
  if (
    typeof playingDurationSec !== 'number' ||
    !Number.isFinite(playingDurationSec) ||
    playingDurationSec <= 0
  ) {
    return false;
  }
  if (
    typeof sourceDurationSec !== 'number' ||
    !Number.isFinite(sourceDurationSec) ||
    sourceDurationSec <= 0
  ) {
    return false;
  }
  return Math.abs(playingDurationSec - sourceDurationSec) <= toleranceSec;
}

export interface EpisodeFallbackAdInput {
  /** Measured length of the playing file/stream in seconds; omit/0 when unknown. */
  playingDurationSec?: number | null;
  /**
   * Bound for AI and transcript ad times: the playing file's measured length, 0 when unknown
   * (unbounded). Never the feed's: the server already bounded them by the length of its cut.
   */
  clampDurationSec: number;
  /**
   * Where an open last sponsor chapter ends. Chapters are the feed's own times, so this may be
   * the feed's length. Defaults to `clampDurationSec`.
   */
  chapterEndSec?: number;
  cachedAdSegments?: SmartSkipRawSegment[];
  cachedPossibleAdSegments?: SmartSkipRawSegment[];
  /** Server-measured length of the cut `cachedAdSegments` came from. */
  cachedDurationSec?: number | null;
  noteAdSegments?: SmartSkipRawSegment[];
  notePossibleAdSegments?: SmartSkipRawSegment[];
  /** Server-measured length of the cut `noteAdSegments` and `transcript` came from. */
  noteDurationSec?: number | null;
  chapters?: Chapter[];
  /**
   * The chapters were read from other audio than what plays (a stream, another download,
   * alternate video): their sponsor chapters offer the Skip Ad button only.
   */
  chaptersButtonsOnly?: boolean;
  /**
   * True only when `chapters` are embedded ID3 chapters verified against the exact playing file
   * (`chapterSkipRule === 'auto'` on embedded chapters, ADR-050). Those timestamps belong to the
   * playing file itself, so pending/unknown DAI alignment state must not demote them.
   */
  chaptersExactToFile?: boolean;
  /**
   * True when audio alignment proved the downloaded file is a different cut than the server's:
   * vetoes same-length auto-skip fallback and keeps feed chapters as buttons only (Revision 2 / F14).
   */
  divergent?: boolean;
  /**
   * True when DAI alignment state is still unknown or pending (cold start before alignment rows
   * hydrate, failed v2 query, or unresolved `contentHash` with a persisted row): blocks
   * server-derived fallback times, transcript auto-skips, and feed sponsor chapters without
   * demoting file-exact embedded chapters.
   */
  daiStatePending?: boolean;
  transcript?: SmartSkipTranscriptCue[];
}

function isConfirmedAiSegment(seg: SmartSkipRawSegment): boolean {
  const conf = typeof seg.confidence === 'number' ? seg.confidence : 0.9;
  return Number.isFinite(conf) && conf >= MIN_AI_CONFIDENCE;
}

interface FallbackSplit {
  autoAi: SmartSkipRawSegment[];
  manualPossible: SmartSkipRawSegment[];
}

/** One source's ad times: auto-skip on a matching length, else its confirmed ones on the button. */
function splitByLengthMatch(
  segments: SmartSkipRawSegment[] | undefined,
  possibleSegments: SmartSkipRawSegment[] | undefined,
  matches: boolean,
  out: FallbackSplit
): void {
  if (Array.isArray(segments) && segments.length > 0) {
    if (matches) out.autoAi.push(...segments);
    else out.manualPossible.push(...segments.filter(isConfirmedAiSegment));
  }
  if (Array.isArray(possibleSegments)) out.manualPossible.push(...possibleSegments);
}

/**
 * Sponsor reads in the note's transcript, for the manual button when its length does not match.
 * Scanned as before 1.0.3: only when no AI ad and no sponsor chapter was found.
 */
function transcriptReadsForButton(params: EpisodeFallbackAdInput): SmartSkipSegment[] {
  const { transcript, chapters, clampDurationSec } = params;
  if (!Array.isArray(transcript) || transcript.length === 0) return [];
  const aiAds = [...(params.cachedAdSegments ?? []), ...(params.noteAdSegments ?? [])];
  if (aiAds.some(isConfirmedAiSegment)) return [];
  const chapterEndSec = params.chapterEndSec ?? clampDurationSec;
  if (detectSponsorChapters(chapters ?? [], chapterEndSec).length > 0) return [];
  return detectSponsorTranscriptSegments(transcript, clampDurationSec);
}

/**
 * Resolves ad segments when no exact `audioHash` match exists. Episode-level AI segments
 * stay in `autoSkip` only when their source `durationSec` matches `playingDurationSec` within
 * 2 s; otherwise they move to `possible` (manual "Skip Ad" button only). Chapters belong to
 * the episode itself and resolve normally.
 */
export function resolveFallbackEpisodeAdSegments(
  params: EpisodeFallbackAdInput
): ResolvedEpisodeAdSegments {
  const out: FallbackSplit = { autoAi: [], manualPossible: [] };
  const { playingDurationSec } = params;
  const divergent = params.divergent === true;
  const blockServerFallback = divergent || params.daiStatePending === true;
  const cachedMatches = !blockServerFallback && doesEpisodeAdDurationMatch(playingDurationSec, params.cachedDurationSec);
  splitByLengthMatch(params.cachedAdSegments, params.cachedPossibleAdSegments, cachedMatches, out);
  const noteMatches = !blockServerFallback && doesEpisodeAdDurationMatch(playingDurationSec, params.noteDurationSec);
  splitByLengthMatch(params.noteAdSegments, params.notePossibleAdSegments, noteMatches, out);
  // Transcript cues share the note's cut: scanned for auto-skip only on its length.
  if (!noteMatches) out.manualPossible.push(...transcriptReadsForButton(params));
  // A file known to be another cut (a DAI variant, or proven divergent by alignment), or a download
  // whose DAI state is still pending/unknown: feed sponsor chapters are buttons only (review round 2,
  // Carbon F1; Revision 2 / F14; Astra F7). Embedded chapters verified against the exact file playing
  // (`chaptersExactToFile`) stay on their own file's timeline and keep auto-skipping (ADR-050).
  const otherCut =
    divergent ||
    isOtherCut(playingDurationSec, params.cachedDurationSec) ||
    isOtherCut(playingDurationSec, params.noteDurationSec);
  const chaptersManual =
    params.chaptersButtonsOnly === true ||
    (!params.chaptersExactToFile && (otherCut || params.daiStatePending === true));
  if (chaptersManual) out.manualPossible.push(...chapterButtons(params.chapters, params.chapterEndSec ?? params.clampDurationSec));

  return resolveEpisodeAdSegments({
    aiSegments: out.autoAi.length > 0 ? out.autoAi : undefined,
    possibleAiSegments: out.manualPossible.length > 0 ? out.manualPossible : undefined,
    chapters: chaptersManual ? undefined : params.chapters,
    // When the chapters are buttons only they arrive through `possibleAiSegments`, so their own
    // show chapters must arrive as the runs that stop the merge.
    protectedShowRuns: chaptersManual
      ? chapterShowRuns(params.chapters, params.chapterEndSec ?? params.clampDurationSec)
      : undefined,
    transcript: noteMatches ? params.transcript : undefined,
    durationSec: params.clampDurationSec,
    chapterEndSec: params.chapterEndSec,
  });
}

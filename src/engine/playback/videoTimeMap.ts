/**
 * Pure audio-to-video timestamp mapping, per-show sync nudge math, and on-device
 * RSS-to-YouTube chapter matching for Watch Video.
 * Zero React Native / Expo imports so every rule stays unit-testable in Node.
 */

export const VIDEO_START_LEAD_SEC = 3;
export const VIDEO_NUDGE_STEP_SEC = 10;
export const MAX_SHOW_VIDEO_OFFSET_SEC = 3_600;
export const MAX_NEIGHBOR_OFFSET_JUMP_SEC = 180;
/** No episode or video runs past a day: a later timestamp is corrupt, never a real time. */
export const MAX_VIDEO_TIMESTAMP_SEC = 86_400;
const MIN_CHAPTER_TITLE_SIMILARITY = 0.55;

export interface VideoChapterOffset {
  audioStartSec: number;
  videoStartSec: number;
}

export interface RssChapterLike {
  startMs: number;
  title: string;
}

export interface YoutubeChapterLike {
  startSec: number;
  title: string;
}

export type VideoNudgeDirection = 'video_ahead' | 'video_behind';

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'about', 'into', 'your', 'our',
  'are', 'was', 'were', 'how', 'why', 'what', 'when', 'where', 'who', 'all', 'not',
  'but', 'you', 'they', 'their', 'have', 'has', 'had', 'will', 'can', 'out', 'new',
  'part', 'chapter', 'episode', 'podcast', 'show', 'segment', 'topic',
]);
const LEADING_INDEX_RE = /^\s*(?:(?:chapter|ch|part|pt)\.?\s*)?\d+[.):\-\s]+/i;
const NON_ALNUM_RE = /[^\p{L}\p{N}]+/gu;

export function clampShowVideoOffsetSec(offsetSec: number): number {
  if (!Number.isFinite(offsetSec)) return 0;
  return Math.max(
    -MAX_SHOW_VIDEO_OFFSET_SEC,
    Math.min(MAX_SHOW_VIDEO_OFFSET_SEC, Math.round(offsetSec))
  );
}

/**
 * The chapter delta (video minus audio) around the playhead, or 0 without chapters. Before
 * the first matched chapter the first delta applies: extra audio there is most often a
 * pre-roll the video does not have.
 */
function chapterDeltaSec(offsets: readonly VideoChapterOffset[], audioPos: number): number {
  if (offsets.length === 0) return 0;
  const sorted = [...offsets].sort((a, b) => a.audioStartSec - b.audioStartSec);
  let active = sorted[0];
  for (const entry of sorted) {
    if (entry.audioStartSec <= audioPos) active = entry;
    else break;
  }
  return active.videoStartSec - active.audioStartSec;
}

/**
 * Maps the audio playhead (seconds) to the video second to open: the chapter delta around
 * the playhead (if any), plus the listener's nudge, minus a 3 s lead (clamped >= 0).
 */
export function mapAudioToVideoSec(params: {
  audioPositionSec: number;
  chapterOffsets?: readonly VideoChapterOffset[] | null;
  nudgeSec?: number;
  leadSec?: number;
}): number {
  const audioPos = Number.isFinite(params.audioPositionSec)
    ? Math.max(0, params.audioPositionSec)
    : 0;
  const lead =
    params.leadSec !== undefined && Number.isFinite(params.leadSec)
      ? Math.max(0, params.leadSec)
      : VIDEO_START_LEAD_SEC;
  const deltaSec =
    chapterDeltaSec(params.chapterOffsets ?? [], audioPos) +
    clampShowVideoOffsetSec(params.nudgeSec ?? 0);
  return Math.max(0, Math.floor(audioPos + deltaSec - lead));
}

/** The chapter delta (video minus audio) around a video second: the inverse of `chapterDeltaSec`. */
/**
 * The audio second of `videoPos` through the video's chapter it falls in, never past where the
 * next chapter starts in the audio: a stretch only the video has (an insert) maps to the audio
 * where the next chapter starts, so leaving the video there skips no podcast (review F13).
 */
function audioThroughVideoChapter(offsets: readonly VideoChapterOffset[], videoPos: number): number {
  if (offsets.length === 0) return videoPos;
  const sorted = [...offsets].sort((a, b) => a.videoStartSec - b.videoStartSec);
  let index = 0;
  sorted.forEach((entry, i) => {
    if (entry.videoStartSec <= videoPos) index = i;
  });
  const active = sorted[index];
  const audio = videoPos - (active.videoStartSec - active.audioStartSec);
  const next = sorted[index + 1];
  return next && next.audioStartSec > active.audioStartSec ? Math.min(audio, next.audioStartSec) : audio;
}

/**
 * Maps a video second back to the audio second it plays (seconds, >= 0): the inverse of
 * `mapAudioToVideoSec` without its lead, which only opens the video a little early. Leaving a
 * video returns the podcast to the moment the video reached.
 */
export function mapVideoToAudioSec(params: {
  videoPositionSec: number;
  chapterOffsets?: readonly VideoChapterOffset[] | null;
  nudgeSec?: number;
}): number {
  const videoPos = Number.isFinite(params.videoPositionSec) ? Math.max(0, params.videoPositionSec) : 0;
  const unnudged = videoPos - clampShowVideoOffsetSec(params.nudgeSec ?? 0);
  return Math.max(0, Math.round(audioThroughVideoChapter(params.chapterOffsets ?? [], unnudged)));
}

/**
 * How one Watch Video launch maps time. With chapter offsets the chapters already correct
 * the show's offset, so the nudge starts at 0 and stays with this launch; without them the
 * nudge is the show's remembered offset, and a change is saved for the show.
 */
export interface VideoLaunchTiming {
  chapterOffsets: VideoChapterOffset[];
  nudgeSec: number;
  savesShowOffset: boolean;
}

export function startVideoLaunchTiming(
  chapterOffsets: readonly VideoChapterOffset[],
  showOffsetSec: number
): VideoLaunchTiming {
  return chapterOffsets.length > 0
    ? { chapterOffsets: [...chapterOffsets], nudgeSec: 0, savesShowOffset: false }
    : { chapterOffsets: [], nudgeSec: clampShowVideoOffsetSec(showOffsetSec), savesShowOffset: true };
}

/** The launch moved by one nudge, relative to the time it opened. */
export function nudgeVideoLaunchTiming(
  timing: VideoLaunchTiming,
  direction: VideoNudgeDirection
): VideoLaunchTiming {
  return { ...timing, nudgeSec: applyVideoNudgeOffset(timing.nudgeSec, direction) };
}

/**
 * Adjusts a show's remembered video offset after the listener returns from video:
 *  - `'video_ahead'`: video jumped too far forward -> subtract `stepSec` so next open is earlier.
 *  - `'video_behind'`: video opened too early -> add `stepSec` so next open is later.
 */
export function applyVideoNudgeOffset(
  currentOffsetSec: number,
  direction: VideoNudgeDirection,
  stepSec = VIDEO_NUDGE_STEP_SEC
): number {
  const base = clampShowVideoOffsetSec(currentOffsetSec);
  const step = Number.isFinite(stepSec) && stepSec > 0 ? Math.round(stepSec) : VIDEO_NUDGE_STEP_SEC;
  const delta = direction === 'video_ahead' ? -step : step;
  return clampShowVideoOffsetSec(base + delta);
}

export function formatVideoOffsetLabel(offsetSec: number): string {
  const clamped = clampShowVideoOffsetSec(offsetSec);
  if (clamped === 0) return '0s';
  return clamped > 0 ? `+${clamped}s` : `${clamped}s`;
}

function normalizeTitle(raw: string): string {
  return raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(LEADING_INDEX_RE, '')
    .replace(NON_ALNUM_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function titleTokens(normalized: string): Set<string> {
  return new Set(
    normalized.split(' ').filter((t) => t.length >= 2 && !STOP_WORDS.has(t))
  );
}

function chapterTitleSimilarity(aRaw: string, bRaw: string): number {
  const a = normalizeTitle(aRaw);
  const b = normalizeTitle(bRaw);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  if (shorter.length >= 5 && longer.includes(shorter)) return 0.85;
  const toksA = titleTokens(a);
  const toksB = titleTokens(b);
  if (toksA.size === 0 || toksB.size === 0) return 0;
  let shared = 0;
  for (const t of toksA) if (toksB.has(t)) shared += 1;
  return (2 * shared) / (toksA.size + toksB.size);
}

function isVideoTimestamp(sec: number): boolean {
  return Number.isFinite(sec) && sec >= 0 && sec <= MAX_VIDEO_TIMESTAMP_SEC;
}

/** Validates candidate offsets: ascending audio & video timestamps and bounded neighbor jumps. */
export function validateVideoChapterOffsets(
  rawOffsets: readonly VideoChapterOffset[],
  minRequired = 2
): VideoChapterOffset[] {
  const cleaned: VideoChapterOffset[] = [];
  const seenVideo = new Set<number>();
  for (const item of rawOffsets) {
    const audio = Math.round(item.audioStartSec);
    const video = Math.round(item.videoStartSec);
    if (!isVideoTimestamp(audio) || !isVideoTimestamp(video)) continue;
    if (seenVideo.has(video)) continue;
    seenVideo.add(video);
    cleaned.push({ audioStartSec: audio, videoStartSec: video });
  }
  cleaned.sort((a, b) => a.videoStartSec - b.videoStartSec);
  if (cleaned.length < minRequired) return [];
  for (let i = 1; i < cleaned.length; i += 1) {
    if (cleaned[i].audioStartSec <= cleaned[i - 1].audioStartSec) return [];
    const prevDelta = cleaned[i - 1].videoStartSec - cleaned[i - 1].audioStartSec;
    const currDelta = cleaned[i].videoStartSec - cleaned[i].audioStartSec;
    if (Math.abs(currDelta - prevDelta) > MAX_NEIGHBOR_OFFSET_JUMP_SEC) return [];
  }
  return cleaned;
}

/** Deterministic on-device RSS chapter to YouTube chapter matcher (0 model calls). */
export function matchLocalChaptersToYoutube(
  rssChapters: readonly RssChapterLike[],
  ytChapters: readonly YoutubeChapterLike[]
): VideoChapterOffset[] {
  if (rssChapters.length < 2 || ytChapters.length < 3) return [];
  const sortedRss = [...rssChapters]
    .filter((c) => Number.isFinite(c.startMs) && c.startMs >= 0 && c.title.trim())
    .sort((a, b) => a.startMs - b.startMs);

  // The match walks both lists forward in time, so both must be in time order.
  const sortedYt = ytChapters
    .filter((c) => isVideoTimestamp(c.startSec) && c.title.trim())
    .sort((a, b) => a.startSec - b.startSec);

  const candidates: VideoChapterOffset[] = [];
  let minRssIdx = 0;
  for (const yt of sortedYt) {
    let bestIdx = -1;
    let bestScore = 0;
    for (let i = minRssIdx; i < sortedRss.length; i += 1) {
      const score = chapterTitleSimilarity(yt.title, sortedRss[i].title);
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0 && bestScore >= MIN_CHAPTER_TITLE_SIMILARITY) {
      candidates.push({
        audioStartSec: Math.round(sortedRss[bestIdx].startMs / 1000),
        videoStartSec: Math.round(yt.startSec),
      });
      minRssIdx = bestIdx + 1;
    }
  }
  const minRequired = Math.max(2, Math.ceil(sortedYt.length / 2));
  return validateVideoChapterOffsets(candidates, minRequired);
}

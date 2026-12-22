/**
 * The player's tabs (Dan, 2026-12-16): no Artwork tab (the top-right artwork opens the artwork);
 * a Video tab, where the Artwork tab was, only when the episode has a known video (the feed's
 * own video, or a YouTube video the feed names or the server found). The Video tab shows the
 * artwork as a poster with a play control until the video plays there.
 * Zero React Native / Expo imports so every rule stays unit-testable in Node.
 */

import type { InlineVisibility } from './inlineYoutube';
import { WatchVideoPlan } from './videoLookup';

export type PlayerViewTab = 'notes' | 'video' | 'chapters' | 'queue' | 'marks';

/** The video the Video tab plays: the feed's own stream, or YouTube inline. */
export type KnownVideoKind = 'feed' | 'youtube';

/**
 * The episode's known video: the feed's video (the episode plays as video, or has a video
 * variant), a YouTube video playing inline (a tap found one though the menu knew only a Spotify
 * link), else a YouTube video the Watch Video plan names. A Spotify link is no video Spruce
 * plays, so it gives no Video tab (Watch Video still opens it).
 */
export function knownVideoKind(input: {
  isVideo: boolean;
  hasFeedVideo: boolean;
  plan: WatchVideoPlan;
  /** A YouTube video of this episode plays inline now. */
  inlineActive: boolean;
}): KnownVideoKind | null {
  if (input.isVideo || input.hasFeedVideo) return 'feed';
  if (input.inlineActive) return 'youtube';
  const { plan } = input;
  if (plan.kind === 'youtube') return 'youtube';
  // A YouTube video the server named stays the Video tab's, also when a Spotify link is the
  // menu's fallback (review F19).
  if (plan.kind === 'discover' && (plan.fallback.kind === 'youtube' || plan.serverVideoId)) return 'youtube';
  return null;
}

export function playerTabsFor(hasVideo: boolean): PlayerViewTab[] {
  return hasVideo ? ['notes', 'video', 'chapters', 'queue', 'marks'] : ['notes', 'chapters', 'queue', 'marks'];
}

export interface PlayerTabFacts {
  hasVideo: boolean;
  hasNotes: boolean;
  hasChapters: boolean;
}

/**
 * The tab the player opens on: the video when there is one (the reason to open it), else the
 * first tab with something to read: the notes, else the chapters, else the queue.
 */
export function defaultPlayerTab(facts: PlayerTabFacts): PlayerViewTab {
  if (facts.hasVideo) return 'video';
  if (facts.hasNotes) return 'notes';
  return facts.hasChapters ? 'chapters' : 'queue';
}

/** The tab to keep: the current one while it exists, else the default (a video that went away). */
export function keepPlayerTab(current: PlayerViewTab, facts: PlayerTabFacts): PlayerViewTab {
  return playerTabsFor(facts.hasVideo).includes(current) ? current : defaultPlayerTab(facts);
}

/** What the Video tab shows: the poster until a video plays, then that video. */
export type VideoTabStage = 'poster' | 'feed_video' | 'youtube_inline';

export function videoTabStage(input: { isVideo: boolean; inlineVideoEpisodeId: string | null; episodeId: string }): VideoTabStage {
  if (input.inlineVideoEpisodeId === input.episodeId) return 'youtube_inline';
  return input.isVideo ? 'feed_video' : 'poster';
}

/**
 * The one gate for an inline YouTube video (YouTube's terms: it never plays unseen, and nothing
 * covers it): `visible` while the player screen is on screen, in front, with nothing over it, or
 * YouTube's own fullscreen is on; `covered` under a sheet, a picker, the share sheet, a dialog,
 * iOS over the app (`inactive`) or on a stage too small for YouTube's player (`videoFrameSize`);
 * `hidden` when another screen is pushed over the player or the app is in the background.
 */
export function inlineVisibility(input: {
  focused: boolean;
  appState: string;
  covered: boolean;
  fits: boolean;
  /** YouTube's own fullscreen is on (`InlineVideoSnapshot.fullscreen`). */
  fullscreen?: boolean;
}): InlineVisibility {
  if (!input.focused || input.appState === 'background') return 'hidden';
  if (input.appState !== 'active' || input.covered) return 'covered';
  // Fullscreen is the player, seen, whatever the stage under it (Android rotates it, final
  // check Carbon F2); a stage too small for it pauses it (a start opens YouTube instead).
  return input.fits || input.fullscreen ? 'visible' : 'covered';
}

/** The Video tab's side padding (`styles.videoContainer`). */
export const VIDEO_STAGE_PADDING_PT = 12;
/** Room under the video: the Audio Only chip, the toast row, the chapter line and the terms link. */
export const VIDEO_STAGE_RESERVED_PT = 136;
/**
 * The part of that room that is text at 100%: one line each of the Audio Only label (12 pt),
 * the toast (14 pt), the chapter line (13 pt) and the terms link (12 pt). It grows with the
 * app's part of their chrome scale (`chromeAppFactor`), so Text Size never pushes the rows
 * into the video, and at 100% the room is as before Text Size.
 */
export const VIDEO_STAGE_TEXT_PT = 62;
/** The toast row under the video, at 100%: its height is kept when empty. */
export const VIDEO_NOTICE_ROW_PT = 32;
/** The toast line inside that row, at 100%. */
export const VIDEO_NOTICE_TEXT_PT = 17;
/**
 * The player's stage (notes, chapters, queue, marks, video) keeps at least this share of the
 * window's height, so Text Size never lets the header and controls squeeze it to 0.
 */
export const PLAYER_MIN_STAGE_FRACTION = 0.35;

/**
 * The stage's wanted minimum height, only while Text Size raises the player's bars
 * (`chromeAppPart`, the app's part of their chrome scale, above 1). At 100%, or once the
 * phone's own size is at the chrome cap, the bars are as before Text Size and so is the
 * layout: no minimum.
 */
export function playerStageMinHeight(windowHeight: number, chromeAppPart = 1): number {
  if (!(windowHeight > 0) || !(chromeAppPart > 1)) return 0;
  return Math.round(windowHeight * PLAYER_MIN_STAGE_FRACTION);
}

export interface PlayerStageLayout {
  /** The header shows one title line and no context strip, to give the stage its room. */
  compact: boolean;
  /** The stage's minimum height: never more than what the bars leave, so no control leaves the screen. */
  stageMinHeight: number;
}

/**
 * Fits the stage minimum to the measured player. When the full header, the bottom bars and
 * the minimum do not all fit, the header goes compact (one title line, no context strip); the
 * minimum is then cut to the room the bars leave, so the controls always stay on screen.
 * `fullHeaderHeight` is the header measured while not compact; 0 until measured.
 */
export function playerStageLayout(input: {
  wantedMinHeight: number;
  availableHeight: number;
  fullHeaderHeight: number;
  headerHeight: number;
  bottomHeight: number;
}): PlayerStageLayout {
  const { wantedMinHeight, availableHeight, fullHeaderHeight, headerHeight, bottomHeight } = input;
  if (!(wantedMinHeight > 0) || !(availableHeight > 0) || !(fullHeaderHeight > 0)) {
    return { compact: false, stageMinHeight: 0 };
  }
  const compact = fullHeaderHeight + bottomHeight + wantedMinHeight > availableHeight;
  const header = compact ? headerHeight : fullHeaderHeight;
  const room = Math.max(0, availableHeight - header - bottomHeight);
  return { compact, stageMinHeight: Math.min(wantedMinHeight, room) };
}

/** The room under the video for this app's part of the chrome scale (never less than at 100%). */
export function videoStageReservedPt(textScale = 1): number {
  return VIDEO_STAGE_RESERVED_PT + VIDEO_STAGE_TEXT_PT * (Math.max(1, textScale) - 1);
}

/** The toast row's height for this app's part of the chrome scale (never less than at 100%). */
export function videoNoticeRowHeight(textScale = 1): number {
  return Math.ceil(VIDEO_NOTICE_ROW_PT + VIDEO_NOTICE_TEXT_PT * (Math.max(1, textScale) - 1));
}
/** YouTube's Required Minimum Functionality: a player viewport of at least 200 × 200. */
export const YOUTUBE_MIN_PLAYER_PT = 200;

export interface VideoFrame {
  width: number;
  height: number;
  /** YouTube's player fits: at least 200 × 200 with nothing of Spruce's over it. */
  fits: boolean;
}

/**
 * The Video tab's frame for the poster and YouTube's player: 16:9, as wide as the stage allows
 * and no taller than the room left above the rows under it, so nothing of Spruce's ever overlaps
 * it (letterboxed on an iPad or a landscape phone). Null until the stage is measured.
 */
export function videoFrameSize(
  stage: { width: number; height: number },
  textScale = 1
): VideoFrame | null {
  if (!(stage.width > 0) || !(stage.height > 0)) return null;
  const roomAcross = stage.width - 2 * VIDEO_STAGE_PADDING_PT;
  const roomAbove = stage.height - videoStageReservedPt(textScale);
  const width = Math.max(0, Math.floor(Math.min(roomAcross, (roomAbove * 16) / 9)));
  const height = Math.floor((width * 9) / 16);
  return { width, height, fits: width >= YOUTUBE_MIN_PLAYER_PT && height >= YOUTUBE_MIN_PLAYER_PT };
}

/**
 * The poster's and the notice's frame: the player's while the player fits, so the poster becomes
 * the video in place. On a stage too small for the player (large text, a short screen) they take
 * the full width instead and the tab scrolls; a frame of a few points would hide their buttons.
 */
export function posterFrameSize(frame: VideoFrame | null): VideoFrame | null {
  return frame?.fits ? frame : null;
}

/**
 * Where the player's toasts ("Switched to Video", "Paused") show: over the stage, or in a row
 * below the video while YouTube plays inline, since YouTube's terms let nothing cover its player.
 */
export type HudPlacement = 'over_stage' | 'below_video';

export function hudPlacement(input: { viewTab: PlayerViewTab; videoStage: VideoTabStage }): HudPlacement {
  return input.viewTab === 'video' && input.videoStage === 'youtube_inline' ? 'below_video' : 'over_stage';
}

function clockLabel(totalSec: number): string {
  const sec = Math.max(0, Math.floor(totalSec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(sec % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/** The poster's play control, read aloud: "Watch video at 12:34". */
export function watchVideoAccessibilityLabel(positionSec: number): string {
  return `Watch video at ${clockLabel(positionSec)}`;
}

/** The source the poster names under its play control: YouTube by name, the feed's own video none. */
export function videoSourceLabel(kind: KnownVideoKind): string | null {
  return kind === 'youtube' ? 'YouTube' : null;
}

export interface StableQueueEntry {
  episodeId: string;
  key: string;
}

/**
 * Assigns stable FlatList keys to `queueEpisodeIds`: unique episode IDs keep their own ID as
 * key, while duplicate occurrences receive per-ID occurrence suffixes (`id#2`, ...) so removing
 * an earlier item never churns keys of later rows.
 */
export function buildStableQueueEntries(queueEpisodeIds: readonly string[]): StableQueueEntry[] {
  const seen = new Map<string, number>();
  const out: StableQueueEntry[] = new Array(queueEpisodeIds.length);
  for (let i = 0; i < queueEpisodeIds.length; i++) {
    const episodeId = queueEpisodeIds[i];
    const count = (seen.get(episodeId) ?? 0) + 1;
    seen.set(episodeId, count);
    out[i] = {
      episodeId,
      key: count === 1 ? episodeId : `${episodeId}#${count}`,
    };
  }
  return out;
}

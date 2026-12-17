/**
 * The player's tabs (Dan, 2026-12-16): no Artwork tab (the top-right artwork opens the artwork);
 * a Video tab, where the Artwork tab was, only when the episode has a known video (the feed's
 * own video, or a YouTube video the feed names or the server found). The Video tab shows the
 * artwork as a poster with a play control until the video plays there.
 * Zero React Native / Expo imports so every rule stays unit-testable in Node.
 */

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
  if (plan.kind === 'discover' && plan.fallback.kind === 'youtube') return 'youtube';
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
 * What the player screen lets an inline YouTube video do (YouTube's terms: it never plays unseen,
 * and nothing covers it): play while visible; pause under one of the player's sheets or while iOS
 * shows something over the app (`inactive`); hand back to the podcast when another screen is
 * pushed over the player.
 */
export type InlineVisibility = 'visible' | 'covered' | 'hidden';

export function inlineVisibility(input: { focused: boolean; appActive: boolean; sheetOpen: boolean }): InlineVisibility {
  if (!input.focused) return 'hidden';
  return input.appActive && !input.sheetOpen ? 'visible' : 'covered';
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

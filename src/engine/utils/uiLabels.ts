import { EpisodeListSize } from '../../models/types';
import type { NoteStatus } from '../notes/notesModel';
import { stripHtmlToText } from './formatters';

/** Description lines an episode row shows at each list size (title-only at 0). */
export const EPISODE_DESCRIPTION_LINES: Record<EpisodeListSize, number> = {
  0: 0,
  1: 1,
  2: 3,
  3: 5,
};

function pluralize(count: number, singular: string, plural: string): string {
  return count === 1 ? singular : plural;
}

/** Names the current list size, so the cycle button says what it changes. */
export function episodeListSizeLabel(level: EpisodeListSize): string {
  const lines = EPISODE_DESCRIPTION_LINES[level];
  if (lines === 0) return 'Episode descriptions: hidden';
  return `Episode descriptions: ${lines} ${pluralize(lines, 'line', 'lines')}`;
}

/** Subscribe button label in search and chart results; names the show it acts on. */
export function subscribeButtonLabel(showTitle: string, subscribed: boolean): string {
  return subscribed ? `${showTitle} added` : `Add ${showTitle}`;
}

/** Playlists footer toggle: says what a tap does, with the count it reveals. */
export function emptyPlaylistsToggleLabel(emptyCount: number, showingEmpty: boolean): string {
  if (showingEmpty) {
    return pluralize(emptyCount, 'Hide empty playlist', 'Hide empty playlists');
  }
  return `Show ${emptyCount} empty ${pluralize(emptyCount, 'playlist', 'playlists')}`;
}

/** Value shown next to the Skip Intro / Skip Outro steppers. */
export function skipTrimValueLabel(seconds: number): string {
  return seconds > 0 ? `${seconds}s` : 'Off';
}

/** Stepper buttons name the setting they change, so VoiceOver never reads only "−" or "+". */
export function stepperButtonLabels(settingName: string): { decrease: string; increase: string } {
  const name = settingName.toLowerCase();
  return { decrease: `Decrease ${name}`, increase: `Increase ${name}` };
}

function countOf(count: number, singular: string): string {
  return `${count} ${pluralize(count, singular, `${singular}s`)}`;
}

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;

/** A time as VoiceOver should say it ("8 minutes 0 seconds"); "8:00" reads as a clock time. */
export function spokenDuration(ms: number): string {
  const totalSeconds = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / MS_PER_SECOND) : 0;
  const hours = Math.floor(totalSeconds / SECONDS_PER_HOUR);
  const minutes = Math.floor((totalSeconds % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE);
  const seconds = totalSeconds % SECONDS_PER_MINUTE;
  const parts: string[] = [];
  if (hours > 0) parts.push(countOf(hours, 'hour'));
  if (hours > 0 || minutes > 0) parts.push(countOf(minutes, 'minute'));
  parts.push(countOf(seconds, 'second'));
  return parts.join(' ');
}

/**
 * Seek bar value: the position "of" the length (or position alone when unknown),
 * followed by the active chapter title when the episode has chapters.
 */
export function playbackPositionValueText(
  positionMs: number,
  durationMs: number,
  chapterTitle?: string | null
): string {
  const position = spokenDuration(positionMs);
  const base = durationMs > 0 ? `${position} of ${spokenDuration(durationMs)}` : position;
  const trimmedChapter = chapterTitle?.trim();
  return trimmedChapter ? `${base}, ${trimmedChapter}` : base;
}

/** Volume slider value: a 0–1 level as a whole percent. */
export function percentValueText(level: number): string {
  const clamped = Math.max(0, Math.min(1, level));
  return `${Math.round(clamped * 100)}%`;
}

const SPEED_DECIMALS = 100;

/** Speed slider value: "1.25 times", without float noise. */
export function speedValueText(rate: number): string {
  return `${Math.round(rate * SPEED_DECIMALS) / SPEED_DECIMALS} times`;
}

/** One VoiceOver swipe up or down on a slider, kept inside the slider's range. */
export function stepWithinRange(value: number, delta: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value + delta));
}

/** Mini player button: names the episode, then the show when there is one. */
export function nowPlayingLabel(episodeTitle: string, showTitle: string | undefined): string {
  return showTitle ? `Now playing: ${episodeTitle}, ${showTitle}` : `Now playing: ${episodeTitle}`;
}

const NOTE_STATUS_WORDS: Record<NoteStatus, string> = {
  ready: 'Ready',
  processing: 'Transcribing',
  queued: 'Queued',
  pending_backfill: 'Queued',
  failed: 'Failed',
};

/**
 * Notes list row: show, status, then episode title; the status pill is only an icon or spinner
 * to VoiceOver. A failed card adds the reason it shows, which the label would otherwise hide.
 */
export function noteRowLabel(
  showTitle: string,
  status: NoteStatus,
  episodeTitle: string,
  failureReason?: string
): string {
  const label = `${showTitle}, ${NOTE_STATUS_WORDS[status]}, ${episodeTitle}`;
  return failureReason ? `${label}. ${failureReason}` : label;
}

export const NO_SHOW_DESCRIPTION = 'No description available.';

/** Show preview body: the directory's description as plain text, or a note that there is none. */
export function showPreviewDescription(rawDescription: string | undefined): string {
  return stripHtmlToText(rawDescription ?? '') || NO_SHOW_DESCRIPTION;
}

/** Show preview line under the author: genres, then the episode count when the directory knows it. */
export function showPreviewMeta(genres: string[], episodeCount: number | undefined): string {
  const parts = [...genres];
  if (episodeCount && episodeCount > 0) parts.push(countOf(episodeCount, 'episode'));
  return parts.join(' • ');
}

/** Directory row button (opens the preview): show and maker, without the badge glyphs. */
export function directoryRowLabel(title: string, author: string, hasVideo: boolean | undefined): string {
  return [title, author, hasVideo ? 'video' : ''].filter(Boolean).join(', ');
}

export type EpisodeListScope = 'all' | 'unplayed' | 'downloaded';

/** Subtitle under "Episode Actions", naming how many episodes the batch menu affects. */
export function episodeBatchScopeLabel(
  count: number,
  scope: EpisodeListScope = 'all',
  isFiltered = false
): string {
  const qualifier = [isFiltered ? 'matching' : '', scope === 'all' ? '' : scope]
    .filter(Boolean)
    .join(' ');
  const noun = pluralize(count, 'episode', 'episodes');
  return [String(count), qualifier, noun].filter(Boolean).join(' ');
}

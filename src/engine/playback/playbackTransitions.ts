/**
 * Pure playback decisions shared by the store and the playback controller: pauses and resumes
 * that come from the lock screen or CarPlay, Resume-Back,
 * stale loads, the sleep-timer fade under the volume leveler, the Smart Speed permission
 * prompt, and which mark-played triggers count as "listened" for paid Notes capture.
 * Zero React Native / Expo imports so every rule stays unit-testable in Node.
 */

import { DownloadStatus, Episode, Playlist } from '../../models/types';
import { isFallbackTarget, playsAppPickedEntry } from './advanceTarget';

/** A pause shorter than this resumes in place; a longer one rewinds by Resume-Back. */
export const RESUME_BACK_MIN_PAUSE_MS = 5_000;
/** The fade and leveler never go fully silent, so the listener can tell playback is live. */
export const MIN_AUDIBLE_VOLUME = 0.05;

export interface StatusSample {
  isPlaying: boolean;
  isBuffering: boolean;
  isLoaded: boolean;
  didJustFinish: boolean;
}

export type ExternalTransition = 'external_pause' | 'external_resume' | 'none';

/**
 * Detects play/pause changes the app did not make itself (lock screen, CarPlay, headset,
 * interruptions). App-made changes update the store first, so the store already agrees.
 */
export function classifyExternalTransition(params: {
  previousStatusPlaying: boolean;
  status: StatusSample;
  storeIsPlaying: boolean;
  /** The app paused this item itself (Skip Outro) and no paused status has come back yet. */
  selfPausePending?: boolean;
}): ExternalTransition {
  const { previousStatusPlaying, status, storeIsPlaying } = params;
  if (!status.isLoaded || status.isBuffering || status.didJustFinish) return 'none';
  // A playing status queued before the app's own pause landed is its echo, not a resume.
  if (params.selfPausePending && status.isPlaying) return 'none';
  if (previousStatusPlaying && !status.isPlaying && storeIsPlaying) return 'external_pause';
  if (!previousStatusPlaying && status.isPlaying && !storeIsPlaying) return 'external_resume';
  return 'none';
}

/**
 * A play-state change from outside the app is the listener's action only once its item has
 * played. The item's first playing status is its load's own start (or its deferred seek's
 * play), not a resume, so it never cancels a Next or an advance.
 */
export function externalChangeIsListenerAction(
  transition: ExternalTransition,
  itemPlayedBefore: boolean
): boolean {
  return transition !== 'none' && itemPlayedBefore;
}

/** The app's own pause has landed once the item reports a settled status that is not playing. */
export function selfPauseSettled(status: StatusSample): boolean {
  return status.isLoaded && !status.isBuffering && !status.isPlaying;
}

/** Where a native stream error hit: the controller item and its position. */
export interface StreamErrorMark {
  generation: number;
  positionMs: number;
}

/**
 * A transient stream error is over once the same item plays on past the point where it
 * failed, with no error. A new item or a stalled one keeps the message.
 */
export function streamRecovered(
  mark: StreamErrorMark | null,
  status: { generation: number; isPlaying: boolean; positionMs: number; error: string | null }
): boolean {
  return (
    mark !== null &&
    status.generation === mark.generation &&
    status.isPlaying &&
    !status.error &&
    status.positionMs > mark.positionMs
  );
}

export function resolveResumeBackTargetMs(params: {
  pausedAtMs: number | null;
  nowMs: number;
  positionMs: number;
  resumeBackSeconds: number;
}): number | null {
  const { pausedAtMs, nowMs, positionMs, resumeBackSeconds } = params;
  if (pausedAtMs === null || nowMs - pausedAtMs <= RESUME_BACK_MIN_PAUSE_MS) return null;
  if (resumeBackSeconds <= 0) return null;
  return Math.max(0, positionMs - resumeBackSeconds * 1000);
}

export type LoadOutcome = 'discard' | 'drop' | 'commit_paused' | 'commit_playing';

/**
 * A load that finished after the user paused (or started another request) still owns the
 * player. Committing it paused keeps the store and the player on the same episode. A
 * conditional load (an advance or a Notes play, which passes `stillWanted`) is dropped
 * instead: a newer request, even one with no listener action (a tap elsewhere), owns playback.
 */
export function classifyLoadOutcome(params: {
  superseded: boolean;
  requestIsCurrent: boolean;
  conditional?: boolean;
}): LoadOutcome {
  if (params.superseded) return 'discard';
  if (params.requestIsCurrent) return 'commit_playing';
  return params.conditional ? 'drop' : 'commit_paused';
}

export type LoadFailureOwner = 'newer_load' | 'paused' | 'current';

/**
 * Who cleans up after a failed load. A newer load owns the player. A Pause only bumps the
 * request counter, so the failed request must still clear its playback ownership; it just
 * does not raise an error alert.
 */
export function classifyLoadFailure(params: {
  requestId: number;
  lastLoadStartRequestId: number;
  currentRequestId: number;
}): LoadFailureOwner {
  if (params.requestId !== params.lastLoadStartRequestId) return 'newer_load';
  return params.requestId === params.currentRequestId ? 'current' : 'paused';
}

/** Volume with the voice leveler gain and the sleep-timer fade applied together. */
export function computeLeveledVolume(
  baseVolume: number,
  levelerGain: number,
  fadeFactor: number
): number {
  const fade = Math.min(1, Math.max(0, fadeFactor));
  return Math.min(1, Math.max(MIN_AUDIBLE_VOLUME, baseVolume * levelerGain * fade));
}

/** Android needs RECORD_AUDIO for Smart Speed; ask once, only while the app is on screen. */
export function shouldPromptForSmartSpeedPermission(state: {
  granted: boolean | null;
  alreadyPrompted: boolean;
  appIsActive: boolean;
}): boolean {
  return state.appIsActive && !state.alreadyPrompted && state.granted !== true;
}

export type PlayedMarkTrigger = 'manual' | 'threshold' | 'finished';

/** Only real listening (threshold or the end of the episode) may start paid Notes capture. */
export function isListenedForNotes(trigger: PlayedMarkTrigger): boolean {
  return trigger !== 'manual';
}

/** Mirrors the controller's choice between the local file and a remote stream. */
export function isLocalPlaybackSource(params: {
  downloadStatus: DownloadStatus;
  localFileExists: boolean;
  overrideMediaUrl?: string;
}): boolean {
  return (
    !params.overrideMediaUrl &&
    params.downloadStatus === 'downloaded' &&
    params.localFileExists
  );
}

/** Counters completion records when an episode ends, and reads again after its awaits. */
export interface CompletionMarks {
  /** The controller generation of the loaded item. */
  generation: number;
  /** Bumped by every play request (tap, Next, Archive link, local-file switch). */
  playRequest: number;
  /** Bumped by every pause, resume, seek, clip start and sleep-timer pause. */
  listenerAction: number;
}

/**
 * Auto-advance only when nothing the listener did supersedes it: no play request still
 * loading when the episode ended, no new request, pause, resume, seek or clip since, and the
 * finished episode is still the current one.
 */
export function completionMayAdvance(params: {
  episodeId: string;
  currentEpisodeId: string | null;
  playLoadingAtEnd: boolean;
  atEnd: CompletionMarks;
  now: CompletionMarks;
}): boolean {
  const { atEnd, now } = params;
  return (
    !params.playLoadingAtEnd &&
    params.currentEpisodeId === params.episodeId &&
    atEnd.generation === now.generation &&
    atEnd.playRequest === now.playRequest &&
    atEnd.listenerAction === now.listenerAction
  );
}

/** How a completion ended: it advanced, it stopped, or the listener's own action won. */
export type CompletionOutcome = 'advance' | 'stop' | 'yield';

/**
 * What the one cleanup after an episode end keeps, read when it runs: the live current
 * episode, a load in flight, the next episode after an advance, and every episode still
 * ahead in the queue, whatever the outcome (a dropped advance's target stays queued). The
 * finished episode goes only when it is none of those, so a listener who restarted it keeps
 * its file.
 */
export function completionRetentionShield(params: {
  outcome: CompletionOutcome;
  currentId: string | null;
  pendingId: string | null;
  nextId: string | null;
  queueIds: readonly string[];
}): string[] {
  const { currentId, queueIds } = params;
  const at = currentId ? queueIds.indexOf(currentId) : -1;
  const next = params.outcome === 'advance' ? params.nextId : null;
  const ids = [currentId, params.pendingId, next, ...queueIds.slice(at + 1)];
  return Array.from(new Set(ids.filter((id): id is string => id !== null)));
}

/**
 * The show a load's commit cleans up for the episode it replaced: a played one kept current
 * (Continuous Play off: its completion shielded the live episode). Not a restart of the same
 * episode, and not an auto-advance, whose completion runs its own cleanup.
 */
export function replacedEpisodeCleanup(params: {
  replaced: Pick<Episode, 'id' | 'podcastId' | 'isPlayed'> | undefined;
  startedId: string;
  automatic: boolean;
}): string | null {
  const { replaced } = params;
  if (!replaced?.isPlayed || params.automatic || replaced.id === params.startedId) return null;
  return replaced.podcastId;
}

/** What an advance still loading knows about its target, read live at each load step. */
export interface AdvanceTarget {
  next: Episode | undefined;
  /** Its show is still subscribed; an Archive stream needs none. */
  showSubscribed: boolean;
  /** The listener removed it from the queue. */
  removed: boolean;
  /** The Unplayed fallback picked it, not the queue. */
  fromFallback: boolean;
}

/**
 * An explicit Next still loading goes on while its target is still there (in the library,
 * subscribed, not removed) and the listener has not paused or sought since. A target the
 * Unplayed fallback picked must still be one: a sync may have marked it played meanwhile.
 * Continuous Play does not apply: the listener asked for the next episode.
 */
export function nextStillWanted(params: AdvanceTarget & { listenerActed: boolean }): boolean {
  const { next } = params;
  if (params.listenerActed || !next || !params.showSubscribed || params.removed) return false;
  return !params.fromFallback || isFallbackTarget(next);
}

/** What an auto-advance still loading checks besides its target. */
export interface AutoAdvanceCheck extends AdvanceTarget {
  listenerActed: boolean;
  continuousPlay: boolean;
  /** A duration sleep timer passed its deadline while the finished player sent no status. */
  sleepTimerExpired: boolean;
  /** An end-of-episode (or chapter) timer was set while the next episode loaded. */
  episodeEndTimerArmed: boolean;
  /** A Play Next or Add to Queue placement, or an entry of a manual playlist. */
  placedByListener: boolean;
  /** The step wraps or replays the list under Loop Lists. */
  looped: boolean;
  loopLists: boolean;
  playlist: Playlist | undefined;
  nowMs: number;
}

/**
 * An auto-advance still loading starts only if nothing since the episode end says otherwise:
 * no reason that stops an explicit Next, Continuous Play still on, no sleep timer past its
 * deadline or set to stop at the episode end, and Loop Lists still on for a loop step. A
 * placement always plays; a loop step never an archived one; any other step as selection
 * decided (`playsAppPickedEntry`, round 21).
 */
export function advanceStillWanted(params: AutoAdvanceCheck): boolean {
  const { next } = params;
  if (!next || !nextStillWanted(params)) return false;
  if (!params.continuousPlay || params.sleepTimerExpired || params.episodeEndTimerArmed) {
    return false;
  }
  if (params.looped && !params.loopLists) return false;
  if (params.placedByListener) return true;
  if (params.looped) return !next.isArchived;
  const { playlist, fromFallback, nowMs } = params;
  return playsAppPickedEntry(next, { playlist, unplayedOnly: fromFallback, nowMs });
}

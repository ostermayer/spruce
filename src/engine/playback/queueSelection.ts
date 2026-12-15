/**
 * Pure next-episode selection for auto-advance and the Next button, honouring the listener's
 * explicit queue edits (`queueEdits.ts`).
 *
 * Product rule: an explicit Play Next or the user's queue order always wins. Every queue
 * advances by position. A smart playlist with Priority Play keeps its upcoming part in
 * priority order, and its history never moves; an entry that left the playlist leaves the
 * upcoming part, unless the listener placed it or Loop Lists replays it. An entry taken out of
 * a manual playlist leaves the history too. Automatic advance passes over archived entries and
 * played ones, except placements, manual playlists and smart lists that take played episodes
 * (`advanceTarget.ts`); Loop Lists then replays from the next entry. An episode removed from the
 * queue never comes back as the next episode.
 * Zero React Native / Expo imports so the rule stays unit-testable in Node.
 */

import { Episode, Playlist, Podcast } from '../../models/types';
import { isArchivePlaybackEpisode } from '../notes/archivePlayback';
import {
  DEFAULT_SMART_RULES,
  evaluatePlaylist,
  matchesSmartRulesApartFromPlayStatus,
} from '../playlists/smartPlaylistEngine';
import { playsAppPickedEntry } from './advanceTarget';
import { orderPlaylistQueue } from './playlistQueue';
import { QueueEdits } from './queueEdits';

type EpisodeIndex = ReadonlyMap<string, Episode>;

export interface NextEpisodeInput {
  currentEpisodeId: string;
  queueIds: readonly string[];
  queueEdits: QueueEdits;
  activePlaylist: Playlist | undefined;
  episodes: Episode[];
  podcastsById: Record<string, Podcast>;
  priorityPlay: boolean;
  /** True when Loop Lists is on and the caller allows wrapping to the start. */
  allowLoop: boolean;
  /** Loop Lists is on, whether or not this call wraps: a smart playlist keeps played entries. */
  loopLists?: boolean;
  /**
   * Loop Lists already wrapped this queue: until it is rebuilt, Next and the advance follow
   * its order and play played entries again, as base did, so every entry stays reachable.
   */
  wrapped?: boolean;
  /** Entries that play only while unplayed, even in a wrapped queue: the Unplayed fallback's. */
  unplayedOnlyIds?: ReadonlySet<string>;
  nowMs?: number;
}

export interface NextEpisodeSelection {
  nextId: string | null;
  queueIds: string[];
  looped: boolean;
}

/** The queue after the current episode; all of it when the current one is not in it. */
function upcomingAfter(queue: readonly string[], currentId: string): string[] {
  const idx = queue.indexOf(currentId);
  return queue.slice(idx + 1).filter((id) => id !== currentId);
}

/** The listener's placements: Play Next right after the current episode, Add to Queue last. */
export interface QueuePlacements {
  playNext: ReadonlySet<string>;
  appended: ReadonlySet<string>;
}

function placementsOf(edits: QueueEdits): QueuePlacements {
  return { playNext: new Set(edits.pinnedIds), appended: new Set(edits.appendedIds) };
}

function isPlaced(placements: QueuePlacements, id: string): boolean {
  return placements.playNext.has(id) || placements.appended.has(id);
}

export interface RefreshRules {
  /** The upcoming order: Priority Play's when it applies. */
  orderUpcoming?: (ids: string[]) => string[];
  /** An upcoming entry that left the playlist and still stays (Loop Lists keeps played ones). */
  keepsLeaver?: (id: string) => boolean;
  /** A history entry that stays: a manual playlist keeps only the entries still in it. */
  keepsPassed?: (id: string) => boolean;
}

/**
 * Merges a freshly evaluated playlist into the queue. The history (the entries `keepsPassed`
 * keeps) and the current episode stay where they are, even once it is finished, and nothing
 * passed comes back. The upcoming part is the playlist's entries not passed yet, in the
 * playlist's own order (so a manual reorder counts), then the upcoming entries `keepsLeaver`
 * keeps, all put in order by `orderUpcoming`. Play Next items stay right after the current
 * episode and Add to Queue items at the end, in the playlist or not: the listener put them there.
 */
export function mergeRefreshedQueue(
  previousQueue: readonly string[],
  refreshedIds: readonly string[],
  currentId: string,
  placements: QueuePlacements,
  rules: RefreshRules = {}
): string[] {
  const { orderUpcoming = (ids: string[]) => ids, keepsLeaver = () => false } = rules;
  const { keepsPassed = () => true } = rules;
  const at = previousQueue.indexOf(currentId);
  const history = previousQueue.slice(0, Math.max(at, 0));
  const kept = [...history.filter(keepsPassed), ...(currentId ? [currentId] : [])];
  const upcoming = upcomingAfter(previousQueue, currentId);
  const passed = new Set([...history, ...kept]);
  const evaluated = new Set(refreshedIds);
  const free = (id: string) => !passed.has(id) && !isPlaced(placements, id);
  const appPicked = [
    ...refreshedIds.filter(free),
    ...upcoming.filter((id) => free(id) && !evaluated.has(id) && keepsLeaver(id)),
  ];
  const ordered = [
    ...kept,
    ...upcoming.filter((id) => placements.playNext.has(id)),
    ...orderUpcoming(appPicked),
    ...upcoming.filter((id) => placements.appended.has(id)),
  ];
  return Array.from(new Set(ordered));
}

/** The upcoming order of a refreshed playlist: by priority when Priority Play applies. */
function upcomingOrder(input: NextEpisodeInput, playlist: Playlist, epById: EpisodeIndex) {
  return (ids: string[]): string[] => {
    const episodes = ids.map((id) => epById.get(id)).filter((ep): ep is Episode => !!ep);
    return orderPlaylistQueue(playlist, episodes, input.podcastsById, input.priorityPlay).map(
      (ep) => ep.id
    );
  };
}

/** The queue merged with a fresh evaluation of its playlist, when Priority Play applies. */
function refreshedQueue(
  input: NextEpisodeInput,
  placements: QueuePlacements,
  epById: EpisodeIndex
): string[] {
  const playlist = input.activePlaylist;
  if (!input.priorityPlay || !playlist) return input.queueIds.slice();
  const refreshed = evaluatePlaylist(playlist, input.episodes, input.podcastsById, input.nowMs).map(
    (e) => e.id
  );
  if (refreshed.length === 0) return input.queueIds.slice();
  // Played entries leave a smart playlist through its unplayed rule; Loop Lists keeps them.
  // An entry that left a manual playlist was taken out by the listener, history included,
  // unless it is placed: the listener's Play Next and Add to Queue entries stay, in it or not,
  // so a passed placement plays (I53).
  const loopKeepsPlayed = Boolean(input.loopLists) && playlist.isSmart;
  const inPlaylist = new Set(refreshed);
  const rules: RefreshRules = {
    orderUpcoming: upcomingOrder(input, playlist, epById),
    keepsLeaver: (id) => loopKeepsPlayed && replaysOnLoop(epById.get(id)),
    keepsPassed: (id) => playlist.isSmart || inPlaylist.has(id) || isPlaced(placements, id),
  };
  return mergeRefreshedQueue(input.queueIds, refreshed, input.currentEpisodeId, placements, rules);
}

/**
 * Placements the listener passed by (a later Up Next entry was started) come back, or they
 * would never play and their pins would never be consumed (round 19). A Play Next pin plays
 * right after the current one, after the Play Next entries already there: that is where the
 * refresh merge puts every upcoming Play Next pin, so a queue refreshed twice stays the same
 * (R2). A passed Add to Queue entry comes back at the very end, in its old order (Gemini I50).
 * Only entries that can still play and are not already ahead move: a rerun changes nothing.
 */
export function returnPassedPins(
  queue: readonly string[],
  currentId: string,
  placements: QueuePlacements,
  canPlay: (id: string) => boolean
): string[] {
  const at = queue.indexOf(currentId);
  const ahead = new Set(queue.slice(at + 1));
  const passed = queue.slice(0, Math.max(at, 0)).filter((id) => !ahead.has(id) && canPlay(id));
  const passedPins = passed.filter((id) => placements.playNext.has(id));
  const passedAppended = passed.filter(
    (id) => placements.appended.has(id) && !placements.playNext.has(id)
  );
  if (passedPins.length === 0 && passedAppended.length === 0) return queue.slice();
  const moved = new Set([...passedPins, ...passedAppended]);
  const rest = queue.filter((id) => !moved.has(id));
  let insertAt = rest.indexOf(currentId) + 1;
  while (insertAt < rest.length && placements.playNext.has(rest[insertAt])) insertAt++;
  return [...rest.slice(0, insertAt), ...passedPins, ...rest.slice(insertAt), ...passedAppended];
}

/**
 * The queue Next and the advance pick from: under Priority Play, the playing playlist merged
 * again with placements and removals. Up Next commits it after a change of the playlist's order
 * and after Previous, so it shows what Next will play.
 */
export function refreshedUpcomingQueue(input: NextEpisodeInput): string[] {
  const epById: EpisodeIndex = new Map(input.episodes.map((ep) => [ep.id, ep]));
  return buildEffectiveQueue(input, placementsOf(input.queueEdits), epById);
}

/**
 * The queue Up Next commits: the stored history as it is, the current episode, then the
 * effective upcoming part (`refreshedUpcomingQueue`). Next ignores the history, so it plays
 * the same; Previous, Up Next and the retention shield keep what the listener passed, even an
 * entry the merge drops, such as a played Play Next episode from outside a manual playlist
 * (R7). A returned pin moves out of the history into the upcoming part, so it shows once.
 */
export function upNextQueue(input: NextEpisodeInput): string[] {
  const effective = refreshedUpcomingQueue(input);
  const current = input.currentEpisodeId;
  const at = input.queueIds.indexOf(current);
  if (at === -1) return effective;
  const upcoming = upcomingAfter(effective, current);
  const ahead = new Set(upcoming);
  const history = input.queueIds.slice(0, at).filter((id) => !ahead.has(id));
  // A restored list can hold an id twice; the first one wins, as in the effective queue.
  return Array.from(new Set([...history, current, ...upcoming]));
}

function buildEffectiveQueue(
  input: NextEpisodeInput,
  placements: QueuePlacements,
  epById: EpisodeIndex
): string[] {
  const removed = new Set(input.queueEdits.removedIds);
  const canPlay = (id: string) => !removed.has(id) && epById.has(id);
  const merged = refreshedQueue(input, placements, epById);
  const queue = returnPassedPins(merged, input.currentEpisodeId, placements, canPlay);
  const live = queue.filter((id) => id === input.currentEpisodeId || !removed.has(id));
  // A restored list can hold an id twice; the first one wins, or Next could bounce forever.
  return Array.from(new Set(live));
}

/** The listener's own choice: an entry of a manual playlist, or a placement. */
function isListenerChoice(
  input: NextEpisodeInput,
  episode: Episode,
  placements: QueuePlacements
): boolean {
  const manual = input.activePlaylist !== undefined && !input.activePlaylist.isSmart;
  return manual || isPlaced(placements, episode.id);
}

/**
 * Automatic advance passes over episodes played or archived since they were queued. Explicit
 * placements and a manual playlist are the listener's own choice, so they still play. In a
 * wrapped queue a played entry plays again, except one the Unplayed fallback appended.
 */
function isAdvanceTarget(
  input: NextEpisodeInput,
  episode: Episode,
  placements: QueuePlacements
): boolean {
  if (isListenerChoice(input, episode, placements)) return true;
  const unplayedOnly = input.unplayedOnlyIds?.has(episode.id) === true;
  if (input.wrapped && !unplayedOnly) {
    return isLoopTarget(episode) && staysInPlaylist(input, episode);
  }
  const list = { playlist: input.activePlaylist, unplayedOnly, nowMs: input.nowMs };
  return playsAppPickedEntry(episode, list);
}

/**
 * A wrap replays a smart playlist's entry only while it matches the rules apart from play status
 * (round 16), so a deleted download stays out of Downloaded. Manual lists and show queues pass.
 */
function staysInPlaylist(input: NextEpisodeInput, episode: Episode): boolean {
  const playlist = input.activePlaylist;
  if (!playlist?.isSmart) return true;
  const rules = playlist.rules ?? DEFAULT_SMART_RULES;
  return matchesSmartRulesApartFromPlayStatus(episode, rules, input.nowMs);
}

/** A played entry a wrapped queue plays again: a Loop Lists step, like the wrap itself. */
function replaysInWrap(
  input: NextEpisodeInput,
  episode: Episode,
  placements: QueuePlacements
): boolean {
  if (!input.wrapped || !episode.isPlayed) return false;
  return !isListenerChoice(input, episode, placements);
}

/** Loop Lists replays played episodes, but never archived ones or a session-only stream. */
function isLoopTarget(episode: Episode | undefined): episode is Episode {
  return episode !== undefined && !episode.isArchived && !isArchivePlaybackEpisode(episode);
}

/** A played entry that left a playlist only by being played: Loop Lists plays it again. */
function replaysOnLoop(episode: Episode | undefined): boolean {
  return isLoopTarget(episode) && episode.isPlayed;
}

/**
 * Loop Lists: the next entry by position, played or not, and the start of the list only
 * after the last one. So the whole list plays again, never one episode over and over: the
 * episode that just ended is never the wrap's pick (round 16), and with nothing else to play
 * the list ends. A removed episode never plays again, an entry the Unplayed fallback appended
 * plays only while unplayed, and a smart playlist's entry only while it still matches the
 * rules apart from play status, unless the listener placed it.
 */
function resolveLoopStep(
  input: NextEpisodeInput,
  queue: string[],
  epById: EpisodeIndex,
  placements: QueuePlacements
): NextEpisodeSelection {
  const removed = new Set(input.queueEdits.removedIds);
  const fallbackPlayed = (ep: Episode) => ep.isPlayed && input.unplayedOnlyIds?.has(ep.id) === true;
  const loopable = (id: string) => {
    const ep = epById.get(id);
    if (id === input.currentEpisodeId || removed.has(id) || !isLoopTarget(ep)) return false;
    // The listener's placement plays as it is; the app's own picks keep their rules.
    return isPlaced(placements, id) || (!fallbackPlayed(ep) && staysInPlaylist(input, ep));
  };
  const nextId =
    upcomingAfter(queue, input.currentEpisodeId).find(loopable) ?? queue.find(loopable) ?? null;
  return { nextId, queueIds: queue, looped: nextId !== null };
}

export function resolveNextEpisode(input: NextEpisodeInput): NextEpisodeSelection {
  const epById: EpisodeIndex = new Map(input.episodes.map((ep) => [ep.id, ep]));
  const placements = placementsOf(input.queueEdits);
  const queue = buildEffectiveQueue(input, placements, epById);
  // Position decides: a smart playlist with Priority Play is already in priority order, with
  // Play Next placements right after the current episode.
  const next = upcomingAfter(queue, input.currentEpisodeId)
    .map((id) => epById.get(id))
    .find((ep) => ep !== undefined && isAdvanceTarget(input, ep, placements));
  if (next || !input.allowLoop) {
    const looped = next !== undefined && replaysInWrap(input, next, placements);
    return { nextId: next?.id ?? null, queueIds: queue, looped };
  }
  return resolveLoopStep(input, queue, epById, placements);
}

/** What a play keeps of the live queue: the playlist, the queue order and the listener's edits. */
export interface KeptQueue {
  playlistId?: string | null;
  queueIds?: string[];
  keepQueueEdits?: boolean;
}

/**
 * The queue a note's or a shared link's play keeps: the current one when the episode is the
 * current one or already in it, as an Up Next tap does; none (its show queue) otherwise.
 */
export function keptQueueFor(
  live: { currentEpisodeId: string | null; queueEpisodeIds: readonly string[]; activePlaylistId: string | null },
  episodeId: string
): KeptQueue {
  const queued = live.currentEpisodeId === episodeId || live.queueEpisodeIds.includes(episodeId);
  if (!queued) return {};
  return { playlistId: live.activePlaylistId, queueIds: [...live.queueEpisodeIds], keepQueueEdits: true };
}

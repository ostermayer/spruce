/**
 * Continuous Play from a show. When the show's queue runs out, the unplayed episodes of the
 * built-in Unplayed playlist are appended to it, and the first of them plays. Left out: the
 * current episode, the ones the listener removed, and the ones the listener passed with Next
 * this run. No playlist becomes active: the session stays in show context, so the global
 * Continuous Play setting and the player toggle keep governing it. When that snapshot runs
 * out, the same step runs again on a fresh Unplayed evaluation, and the run ends when Unplayed
 * has nothing left.
 *
 * Product rule (ADR-038): the queue's own next episode (Play Next pins, then position) comes
 * first, then Unplayed, then Loop Lists (the next entry by position, played or not), then
 * stop. Unplayed comes before Loop Lists so a listener who finishes a show hears new episodes
 * before old ones repeat. A queue that has wrapped keeps looping until a new queue starts.
 * Zero React Native / Expo imports so the rule stays unit-testable in Node.
 */

import { Episode, Playlist } from '../../models/types';
import { isArchivePlaybackEpisode } from '../notes/archivePlayback';
import { evaluatePlaylist, UNPLAYED_PLAYLIST_ID } from '../playlists/smartPlaylistEngine';
import { isFallbackTarget } from './advanceTarget';
import { orderPlaylistQueue } from './playlistQueue';
import { NextEpisodeInput, NextEpisodeSelection, resolveNextEpisode } from './queueSelection';

// Defined with the built-in playlists: smartPlaylistEngine importing it from here would be a cycle.
export { UNPLAYED_PLAYLIST_ID };

/** The most episodes one Unplayed snapshot appends; the next run-out takes the rest. */
export const MAX_UNPLAYED_SNAPSHOT = 200;

export interface ContinuousNextSelection extends NextEpisodeSelection {
  /** Set only when the episode comes from the Unplayed fallback, not from the queue. */
  source?: 'unplayed_fallback';
  /** The snapshot entries the fallback brought in; ids the queue already held are left out. */
  appendedIds?: string[];
}

/** The most passed or fallback-appended ids a saved session keeps; the newest stay. */
export const MAX_PERSISTED_RUN_IDS = 500;

export interface ContinuationContext {
  playlists: readonly Playlist[];
  /** Unplayed episodes the listener passed with Next in this run: they do not come back. */
  passedIds?: readonly string[];
}

/**
 * Playing from a show: no playlist resolves and the episode belongs to a real show. With no
 * current episode (it was dismissed) and no playlist, Next starts from Unplayed too.
 */
function isShowContext(input: NextEpisodeInput): boolean {
  // A stale playlist id that no longer resolves leaves the session in show context.
  if (input.activePlaylist) return false;
  const current = input.episodes.find((ep) => ep.id === input.currentEpisodeId);
  if (current === undefined) return true;
  // An Archive stream belongs to no show. Imported media is personal: its queue never joins
  // podcasts, so Loop Lists can never wrap from a podcast back to a personal file.
  const imported = input.podcastsById[current.podcastId]?.isImportedMedia === true;
  return !isArchivePlaybackEpisode(current) && !imported;
}

/**
 * Unplayed's episodes the listener has not passed or removed, in Unplayed's own order. An
 * imported file is personal: it never plays after a podcast on its own.
 */
function unplayedCandidates(
  input: NextEpisodeInput,
  unplayed: Playlist,
  passedIds: readonly string[]
): Episode[] {
  // Played ones are out anyway; an unplayed one that was never reached still plays.
  const excluded = new Set([...passedIds, ...input.queueEdits.removedIds, input.currentEpisodeId]);
  // A manual Unplayed list can hold played or archived episodes; the rule is "next unplayed".
  return evaluatePlaylist(unplayed, input.episodes, input.podcastsById, input.nowMs).filter(
    (ep) =>
      !excluded.has(ep.id) &&
      isFallbackTarget(ep) &&
      !input.podcastsById[ep.podcastId]?.isImportedMedia
  );
}

/** The snapshot's order. Later steps go by position, so Priority Play applies here, once. */
function orderSnapshot(
  input: NextEpisodeInput,
  unplayed: Playlist,
  candidates: Episode[]
): string[] {
  // The playlist queue's rule: Priority Play reorders only app-picked lists, and within a
  // level Unplayed keeps its own order (Settings → Unplayed Order).
  return orderPlaylistQueue(unplayed, candidates, input.podcastsById, input.priorityPlay).map(
    (ep) => ep.id
  );
}

function resolveUnplayedFallback(
  input: NextEpisodeInput,
  context: ContinuationContext,
  queue: readonly string[]
): ContinuousNextSelection | null {
  if (!isShowContext(input)) return null;
  const unplayed = context.playlists.find((pl) => pl.id === UNPLAYED_PLAYLIST_ID);
  if (!unplayed) return null;
  const candidates = unplayedCandidates(input, unplayed, context.passedIds ?? []);
  const fresh = orderSnapshot(input, unplayed, candidates).slice(0, MAX_UNPLAYED_SNAPSHOT);
  if (fresh.length === 0) return null;
  // Appended after the history, so the next step by position follows the snapshot. A fresh
  // id still in the history (never reached) moves, so the queue holds each id once.
  const freshSet = new Set(fresh);
  // An id the queue already held is the list's own entry, not the fallback's: it stays
  // loopable (Gemini I51). The fallback's own pick is still checked at commit by its source.
  const inQueue = new Set(queue);
  return {
    nextId: fresh[0],
    queueIds: [...queue.filter((id) => !freshSet.has(id)), ...fresh],
    looped: false,
    source: 'unplayed_fallback',
    appendedIds: fresh.filter((id) => !inQueue.has(id)),
  };
}

/** Next episode with the show → Unplayed fallback; `input.allowLoop` gates the wrap-around. */
export function resolveContinuousNext(
  input: NextEpisodeInput,
  context: ContinuationContext
): ContinuousNextSelection {
  const inQueue = resolveNextEpisode({ ...input, allowLoop: false });
  if (inQueue.nextId) return inQueue;
  const fallback = resolveUnplayedFallback(input, context, inQueue.queueIds);
  if (fallback) return fallback;
  return input.allowLoop ? resolveNextEpisode(input) : inQueue;
}

/**
 * Whether an advance to `nextId` must still find it unplayed when it commits: the Unplayed
 * fallback's own pick, or a later entry of a snapshot it appended this run, which a sync may
 * have marked played meanwhile. This holds in a wrapped queue and for a loop step too (round
 * 10: selection never replays such an entry). A Play Next or Add to Queue placement is the
 * listener's own choice.
 */
export function needsUnplayedAtCommit(params: {
  selection: ContinuousNextSelection;
  nextId: string;
  appendedIds: ReadonlySet<string>;
  placedByListener: boolean;
}): boolean {
  const { selection } = params;
  if (params.placedByListener) return false;
  return selection.source === 'unplayed_fallback' || params.appendedIds.has(params.nextId);
}

/** A run's ids for the saved session: the newest `MAX_PERSISTED_RUN_IDS`, oldest first. */
export function compactRunIds(ids: Iterable<string>): string[] {
  return [...ids].slice(-MAX_PERSISTED_RUN_IDS);
}

/** A saved run's ids on restore: strings still in the library, each once, the newest kept. */
export function sanitizeRunIds(raw: unknown, knownIds: ReadonlySet<string>): string[] {
  if (!Array.isArray(raw)) return [];
  const live = raw.filter((id): id is string => typeof id === 'string' && knownIds.has(id));
  return compactRunIds(new Set(live));
}

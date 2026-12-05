/**
 * Pure next-episode selection for auto-advance and the Next button, and the explicit queue
 * edits (Play Next, Add to Queue, removals) it honours.
 *
 * Product rule: an explicit Play Next or the user's queue order always wins. Priority Play
 * only chooses among episodes the app picked (a smart playlist or the show list), never
 * inside a manual playlist. An episode the user removed from the queue never comes back as
 * the next episode.
 * Zero React Native / Expo imports so the rule stays unit-testable in Node.
 */

import { Episode, Playlist, Podcast } from '../../models/types';
import {
  evaluatePlaylist,
  sortByPriorityThenNewest,
} from '../playlists/smartPlaylistEngine';

export interface QueueEdits {
  /** Episodes the user placed with Play Next or Add to Queue. */
  pinnedIds: string[];
  /** Episodes the user removed from the queue with its X button. */
  removedIds: string[];
}

export const EMPTY_QUEUE_EDITS: QueueEdits = { pinnedIds: [], removedIds: [] };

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
  nowMs?: number;
}

export interface NextEpisodeSelection {
  nextId: string | null;
  queueIds: string[];
  looped: boolean;
}

function upcomingAfter(queue: readonly string[], currentId: string): string[] {
  const idx = queue.indexOf(currentId);
  return idx >= 0 ? queue.slice(idx + 1).filter((id) => id !== currentId) : [];
}

function leadingRun(ids: readonly string[], keep: (id: string) => boolean): string[] {
  const out: string[] = [];
  for (const id of ids) {
    if (!keep(id)) break;
    out.push(id);
  }
  return out;
}

/**
 * Re-applies the user's explicit placements to a freshly evaluated playlist: Play Next items
 * stay right after the current episode, Add to Queue items stay at the end.
 */
export function mergeRefreshedQueue(
  previousQueue: readonly string[],
  refreshedIds: readonly string[],
  currentId: string,
  pinned: ReadonlySet<string>
): string[] {
  const leadingPinned = leadingRun(upcomingAfter(previousQueue, currentId), (id) =>
    pinned.has(id)
  );
  const leadSet = new Set(leadingPinned);
  const trailingPinned = previousQueue.filter(
    (id) => pinned.has(id) && !leadSet.has(id) && id !== currentId
  );
  const appPicked = refreshedIds.filter((id) => id === currentId || !pinned.has(id));
  // A finished episode can drop out of a smart playlist; keep it as the anchor for Up Next.
  const anchored = appPicked.includes(currentId) ? appPicked : [currentId, ...appPicked];
  const curIdx = anchored.indexOf(currentId);
  const ordered = [
    ...anchored.slice(0, curIdx + 1),
    ...leadingPinned,
    ...anchored.slice(curIdx + 1),
    ...trailingPinned,
  ];
  return Array.from(new Set(ordered));
}

function buildEffectiveQueue(input: NextEpisodeInput, pinned: ReadonlySet<string>): string[] {
  const removed = new Set(input.queueEdits.removedIds);
  let queue: string[] = input.queueIds.slice();
  if (input.priorityPlay && input.activePlaylist) {
    const refreshed = evaluatePlaylist(
      input.activePlaylist,
      input.episodes,
      input.podcastsById,
      input.nowMs
    ).map((e) => e.id);
    if (refreshed.length > 0) {
      queue = mergeRefreshedQueue(input.queueIds, refreshed, input.currentEpisodeId, pinned);
    }
  }
  return queue.filter((id) => id === input.currentEpisodeId || !removed.has(id));
}

function pickPriorityCandidate(
  input: NextEpisodeInput,
  queue: readonly string[],
  epById: ReadonlyMap<string, Episode>,
  pinned: ReadonlySet<string>
): string | null {
  // A manual playlist is the user's own order; only app-picked lists may be reordered.
  if (input.activePlaylist && !input.activePlaylist.isSmart) return null;
  const candidates = queue
    .map((id) => epById.get(id))
    .filter(
      (e): e is Episode =>
        e !== undefined && e.id !== input.currentEpisodeId && !pinned.has(e.id) && !e.isPlayed
    );
  if (candidates.length === 0) return null;
  // Without a playlist, a single-show queue already follows the show's own sort order.
  if (!input.activePlaylist && new Set(candidates.map((e) => e.podcastId)).size < 2) {
    return null;
  }
  return sortByPriorityThenNewest(candidates, input.podcastsById)[0]?.id ?? null;
}

export function resolveNextEpisode(input: NextEpisodeInput): NextEpisodeSelection {
  const epById = new Map<string, Episode>();
  for (const ep of input.episodes) epById.set(ep.id, ep);
  const pinned = new Set(input.queueEdits.pinnedIds);
  const queue = buildEffectiveQueue(input, pinned);
  const upcoming = upcomingAfter(queue, input.currentEpisodeId).filter((id) => epById.has(id));

  let nextId: string | null = null;
  if (upcoming.length > 0 && pinned.has(upcoming[0])) {
    nextId = upcoming[0];
  } else if (input.priorityPlay) {
    nextId = pickPriorityCandidate(input, queue, epById, pinned);
  }
  nextId = nextId ?? upcoming[0] ?? null;
  if (nextId || !input.allowLoop) {
    return { nextId, queueIds: queue, looped: false };
  }
  const firstValid = queue.find((id) => epById.has(id)) ?? null;
  return { nextId: firstValid, queueIds: queue, looped: firstValid !== null };
}

export function pinQueueEpisode(edits: QueueEdits, episodeId: string): QueueEdits {
  return {
    pinnedIds: [...edits.pinnedIds.filter((id) => id !== episodeId), episodeId],
    removedIds: edits.removedIds.filter((id) => id !== episodeId),
  };
}

export function removeQueueEpisode(edits: QueueEdits, episodeId: string): QueueEdits {
  return {
    pinnedIds: edits.pinnedIds.filter((id) => id !== episodeId),
    removedIds: [...edits.removedIds.filter((id) => id !== episodeId), episodeId],
  };
}

/** A pinned episode is consumed once it starts playing. */
export function consumePinnedEpisode(edits: QueueEdits, episodeId: string): QueueEdits {
  if (!edits.pinnedIds.includes(episodeId)) return edits;
  return { ...edits, pinnedIds: edits.pinnedIds.filter((id) => id !== episodeId) };
}

/** Undo of a swipe Delete: the episode may be picked as the next episode again. */
export function clearQueueRemoval(edits: QueueEdits, episodeId: string): QueueEdits {
  if (!edits.removedIds.includes(episodeId)) return edits;
  return { ...edits, removedIds: edits.removedIds.filter((id) => id !== episodeId) };
}

/** An explicit queue edit: Play Next, Add to Queue, the X button or swipe Delete, or Undo. */
export interface QueueEditAction {
  kind: 'play_next' | 'add_to_end' | 'remove' | 'restore';
  episodeId: string;
}

/** Play Next: right after the current episode, or first when it is not in the queue. */
function placeNext(
  queue: readonly string[],
  currentId: string | null,
  episodeId: string
): string[] {
  const rest = queue.filter((id) => id !== episodeId);
  const at = currentId ? rest.indexOf(currentId) + 1 : 0;
  return [...rest.slice(0, at), episodeId, ...rest.slice(at)];
}

/** The queue after an explicit edit. Undo puts the episode back itself: it knows where. */
export function applyQueueEditAction(
  queue: readonly string[],
  currentId: string | null,
  action: QueueEditAction
): string[] {
  const { episodeId } = action;
  switch (action.kind) {
    case 'play_next':
      return placeNext(queue, currentId, episodeId);
    case 'add_to_end':
      return queue.includes(episodeId) ? [...queue] : [...queue, episodeId];
    case 'remove':
      return queue.filter((id) => id !== episodeId);
    case 'restore':
      return [...queue];
  }
}

/** The pins and removals after an explicit edit. */
export function recordQueueEditAction(edits: QueueEdits, action: QueueEditAction): QueueEdits {
  switch (action.kind) {
    case 'play_next':
    case 'add_to_end':
      return pinQueueEpisode(edits, action.episodeId);
    case 'remove':
      return removeQueueEpisode(edits, action.episodeId);
    case 'restore':
      return clearQueueRemoval(edits, action.episodeId);
  }
}

/** Explicit queue edits in order, numbered so a load can find the ones made after it began. */
export interface QueueEditLog {
  lastSeq: number;
  entries: readonly { seq: number; action: QueueEditAction }[];
}

export const EMPTY_QUEUE_EDIT_LOG: QueueEditLog = { lastSeq: 0, entries: [] };

/** A load takes seconds; no listener makes this many queue edits inside one. */
export const MAX_LOGGED_QUEUE_EDITS = 100;

export function appendQueueEditLog(log: QueueEditLog, action: QueueEditAction): QueueEditLog {
  const seq = log.lastSeq + 1;
  const entries = [...log.entries, { seq, action }].slice(-MAX_LOGGED_QUEUE_EDITS);
  return { lastSeq: seq, entries };
}

/**
 * Where a load starts reading the edit log. A play that waited before it began loading (an
 * Archive link) passes the position from its tap, so edits made during that wait replay too.
 */
export function queueEditMarkForLoad(log: QueueEditLog, requestedAt?: number): number {
  return requestedAt ?? log.lastSeq;
}

export function queueEditActionsAfter(log: QueueEditLog, seq: number): QueueEditAction[] {
  return log.entries.filter((entry) => entry.seq > seq).map((entry) => entry.action);
}

/**
 * A load can take seconds, and the queue it commits was built before it began. The explicit
 * edits made meanwhile are replayed in order onto that queue, so Play Next, Add to Queue and
 * removals survive the commit. The loading episode is the new current one and stays put.
 */
export function replayQueueEditActions(
  loadedQueue: readonly string[],
  loadedEpisodeId: string,
  actions: readonly QueueEditAction[]
): string[] {
  let queue = [...loadedQueue];
  // Where each removal took its episode from, so an Undo that follows puts it back there.
  const removedAt = new Map<string, number>();
  for (const action of actions) {
    const { episodeId } = action;
    if (episodeId === loadedEpisodeId) continue;
    const index = queue.indexOf(episodeId);
    const undoneAt = action.kind === 'restore' && index < 0 ? removedAt.get(episodeId) : undefined;
    // A removal of an episode not in the queue leaves nothing for its Undo to put back.
    if (action.kind === 'remove' && index >= 0) removedAt.set(episodeId, index);
    else if (action.kind === 'remove' || action.kind === 'restore') removedAt.delete(episodeId);
    queue =
      undoneAt === undefined
        ? applyQueueEditAction(queue, loadedEpisodeId, action)
        : reinsertQueueEpisode(queue, episodeId, undoneAt);
  }
  return queue;
}

/** A new queue keeps only the edits made while it loaded. */
export function queueEditsFromActions(actions: readonly QueueEditAction[]): QueueEdits {
  return actions.reduce(recordQueueEditAction, EMPTY_QUEUE_EDITS);
}

/** Puts an episode back at its old queue position (clamped), once. */
export function reinsertQueueEpisode(
  queueIds: readonly string[],
  episodeId: string,
  index: number
): string[] {
  const without = queueIds.filter((id) => id !== episodeId);
  const at = Math.max(0, Math.min(without.length, index));
  return [...without.slice(0, at), episodeId, ...without.slice(at)];
}

/** Bound for queue edits saved with the session; the oldest entries are dropped first. */
export const MAX_PERSISTED_QUEUE_EDITS = 200;

function sanitizeIdList(raw: unknown, knownIds: ReadonlySet<string>): string[] {
  if (!Array.isArray(raw)) return [];
  const ids = raw.filter((id): id is string => typeof id === 'string' && knownIds.has(id));
  return Array.from(new Set(ids)).slice(-MAX_PERSISTED_QUEUE_EDITS);
}

/**
 * Queue edits restored from the saved session: malformed data is dropped, and so are ids of
 * episodes no longer in the library.
 */
export function sanitizeQueueEdits(raw: unknown, knownIds: ReadonlySet<string>): QueueEdits {
  if (!raw || typeof raw !== 'object') return EMPTY_QUEUE_EDITS;
  const value = raw as { pinnedIds?: unknown; removedIds?: unknown };
  const pinnedIds = sanitizeIdList(value.pinnedIds, knownIds);
  const pinned = new Set(pinnedIds);
  const removedIds = sanitizeIdList(value.removedIds, knownIds).filter((id) => !pinned.has(id));
  return { pinnedIds, removedIds };
}

/** Queue edits as saved with the session, bounded in size. */
export function compactQueueEdits(edits: QueueEdits): QueueEdits {
  return {
    pinnedIds: edits.pinnedIds.slice(-MAX_PERSISTED_QUEUE_EDITS),
    removedIds: edits.removedIds.slice(-MAX_PERSISTED_QUEUE_EDITS),
  };
}

/**
 * The listener's explicit queue edits: Play Next, Add to Queue, the X button, swipe Delete and
 * its Undo. Each edit changes Up Next at once and is recorded, so a playlist refresh, a load
 * still running and a restart all honour it.
 * Zero React Native / Expo imports so the rules stay unit-testable in Node.
 */

export interface QueueEdits {
  /** Episodes the user placed with Play Next: they stay right after the current episode. */
  pinnedIds: string[];
  /** Episodes the user placed with Add to Queue: they stay at the end. */
  appendedIds: string[];
  /** Episodes the user removed from the queue with its X button or swipe Delete. */
  removedIds: string[];
}

export const EMPTY_QUEUE_EDITS: QueueEdits = { pinnedIds: [], appendedIds: [], removedIds: [] };

function withoutId(ids: readonly string[], episodeId: string): string[] {
  return ids.filter((id) => id !== episodeId);
}

/** Play Next or Add to Queue: the listener's own placement, which automatic advance honours. */
export function isPlacedByListener(edits: QueueEdits, episodeId: string): boolean {
  return edits.pinnedIds.includes(episodeId) || edits.appendedIds.includes(episodeId);
}

/** Play Next. The latest placement of an episode wins, and it undoes a removal. */
export function pinQueueEpisode(edits: QueueEdits, episodeId: string): QueueEdits {
  return {
    pinnedIds: [...withoutId(edits.pinnedIds, episodeId), episodeId],
    appendedIds: withoutId(edits.appendedIds, episodeId),
    removedIds: withoutId(edits.removedIds, episodeId),
  };
}

/** Add to Queue. The latest placement of an episode wins, and it undoes a removal. */
export function appendQueueEpisode(edits: QueueEdits, episodeId: string): QueueEdits {
  return {
    pinnedIds: withoutId(edits.pinnedIds, episodeId),
    appendedIds: [...withoutId(edits.appendedIds, episodeId), episodeId],
    removedIds: withoutId(edits.removedIds, episodeId),
  };
}

export function removeQueueEpisode(edits: QueueEdits, episodeId: string): QueueEdits {
  return {
    pinnedIds: withoutId(edits.pinnedIds, episodeId),
    appendedIds: withoutId(edits.appendedIds, episodeId),
    removedIds: [...withoutId(edits.removedIds, episodeId), episodeId],
  };
}

/** A placement is consumed once its episode starts playing. */
export function consumePinnedEpisode(edits: QueueEdits, episodeId: string): QueueEdits {
  if (!isPlacedByListener(edits, episodeId)) return edits;
  return {
    ...edits,
    pinnedIds: withoutId(edits.pinnedIds, episodeId),
    appendedIds: withoutId(edits.appendedIds, episodeId),
  };
}

/** Undo of a swipe Delete: the episode may be picked as the next episode again. */
export function clearQueueRemoval(edits: QueueEdits, episodeId: string): QueueEdits {
  if (!edits.removedIds.includes(episodeId)) return edits;
  return { ...edits, removedIds: withoutId(edits.removedIds, episodeId) };
}

/**
 * The Unplayed fallback starts a new queue. Any placement left then is stale (a pending one
 * would have been picked first), but the user's removals still hold.
 */
export function dropQueuePins(edits: QueueEdits): QueueEdits {
  if (edits.pinnedIds.length === 0 && edits.appendedIds.length === 0) return edits;
  return { ...edits, pinnedIds: [], appendedIds: [] };
}

/** An explicit queue edit: Play Next, Add to Queue, the X button or swipe Delete, or Undo. */
export interface QueueEditAction {
  kind: 'play_next' | 'add_to_end' | 'remove' | 'restore';
  episodeId: string;
}

/**
 * Play Next: right after the current episode, or first when it is not in the queue. The
 * current episode itself stays put: moving it would bring back the entries it passed.
 */
function placeNext(
  queue: readonly string[],
  currentId: string | null,
  episodeId: string
): string[] {
  if (episodeId === currentId) return [...queue];
  const rest = queue.filter((id) => id !== episodeId);
  const at = currentId ? rest.indexOf(currentId) + 1 : 0;
  return [...rest.slice(0, at), episodeId, ...rest.slice(at)];
}

/**
 * Add to Queue: any episode but the current one goes to the end, from wherever it was (round
 * 12): a new one, an upcoming one and one already played past alike, so Up Next shows what the
 * record says. The current one stays put: moving it would leave everything after it behind.
 */
function placeAtEnd(
  queue: readonly string[],
  currentId: string | null,
  episodeId: string
): string[] {
  if (episodeId === currentId) return [...queue];
  return [...queue.filter((id) => id !== episodeId), episodeId];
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
      return placeAtEnd(queue, currentId, episodeId);
    case 'remove':
      return queue.filter((id) => id !== episodeId);
    case 'restore':
      return [...queue];
  }
}

/** The placements and removals after an explicit edit. */
export function recordQueueEditAction(edits: QueueEdits, action: QueueEditAction): QueueEdits {
  switch (action.kind) {
    case 'play_next':
      return pinQueueEpisode(edits, action.episodeId);
    case 'add_to_end':
      return appendQueueEpisode(edits, action.episodeId);
    case 'remove':
      return removeQueueEpisode(edits, action.episodeId);
    case 'restore':
      return clearQueueRemoval(edits, action.episodeId);
  }
}

/** A queue and the edits that record how the listener shaped it. */
export interface EditedQueue {
  queue: string[];
  edits: QueueEdits;
}

/**
 * One explicit edit on a queue: the queue after it, and the edits that record it, so the two
 * always agree. Add to Queue moves the episode to the end and records it as appended, so a
 * Priority Play refresh keeps it there and a played one still plays. On the current episode it
 * changes nothing and records nothing (round 12).
 */
export function applyQueueEdit(
  queue: readonly string[],
  currentId: string | null,
  edits: QueueEdits,
  action: QueueEditAction
): EditedQueue {
  const next = applyQueueEditAction(queue, currentId, action);
  const onCurrent = action.kind === 'add_to_end' && action.episodeId === currentId;
  return { queue: next, edits: onCurrent ? edits : recordQueueEditAction(edits, action) };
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
 * removals survive the commit. The loading episode is the new current one and stays put. The
 * edits a new queue keeps are recorded by the same rule as a live edit (`applyQueueEdit`),
 * against the loaded queue; an edit of the loading episode is recorded as it is.
 */
export function replayQueueEdits(
  loadedQueue: readonly string[],
  loadedEpisodeId: string,
  actions: readonly QueueEditAction[]
): EditedQueue {
  let replayed: EditedQueue = { queue: [...loadedQueue], edits: EMPTY_QUEUE_EDITS };
  // Where each removal took its episode from, so an Undo that follows puts it back there.
  const removedAt = new Map<string, number>();
  for (const action of actions) {
    const { episodeId } = action;
    if (episodeId === loadedEpisodeId) {
      replayed = { ...replayed, edits: recordQueueEditAction(replayed.edits, action) };
      continue;
    }
    const index = replayed.queue.indexOf(episodeId);
    const undoneAt = action.kind === 'restore' && index < 0 ? removedAt.get(episodeId) : undefined;
    // A removal of an episode not in the queue leaves nothing for its Undo to put back.
    if (action.kind === 'remove' && index >= 0) removedAt.set(episodeId, index);
    else if (action.kind === 'remove' || action.kind === 'restore') removedAt.delete(episodeId);
    replayed =
      undoneAt === undefined
        ? applyQueueEdit(replayed.queue, loadedEpisodeId, replayed.edits, action)
        : {
            queue: reinsertQueueEpisode(replayed.queue, episodeId, undoneAt),
            edits: recordQueueEditAction(replayed.edits, action),
          };
  }
  return replayed;
}

/**
 * A queue built before a load takes seconds: at commit, drop what left the library or was
 * removed meanwhile, so an old snapshot never brings a removed episode back.
 */
export function keepLiveQueueIds(
  queue: readonly string[],
  startedId: string,
  liveIds: ReadonlySet<string>,
  removedIds: readonly string[]
): string[] {
  const removed = new Set(removedIds);
  return queue.filter((id) => id === startedId || (liveIds.has(id) && !removed.has(id)));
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
 * episodes no longer in the library. A session saved before Add to Queue had its own list
 * has no `appendedIds`; it loads with none.
 */
export function sanitizeQueueEdits(raw: unknown, knownIds: ReadonlySet<string>): QueueEdits {
  if (!raw || typeof raw !== 'object') return EMPTY_QUEUE_EDITS;
  const value = raw as { pinnedIds?: unknown; appendedIds?: unknown; removedIds?: unknown };
  const pinnedIds = sanitizeIdList(value.pinnedIds, knownIds);
  const pinned = new Set(pinnedIds);
  const appendedIds = sanitizeIdList(value.appendedIds, knownIds).filter((id) => !pinned.has(id));
  const placed = new Set([...pinnedIds, ...appendedIds]);
  const removedIds = sanitizeIdList(value.removedIds, knownIds).filter((id) => !placed.has(id));
  return { pinnedIds, appendedIds, removedIds };
}

/** Queue edits as saved with the session, bounded in size. */
export function compactQueueEdits(edits: QueueEdits): QueueEdits {
  return {
    pinnedIds: edits.pinnedIds.slice(-MAX_PERSISTED_QUEUE_EDITS),
    appendedIds: edits.appendedIds.slice(-MAX_PERSISTED_QUEUE_EDITS),
    removedIds: edits.removedIds.slice(-MAX_PERSISTED_QUEUE_EDITS),
  };
}

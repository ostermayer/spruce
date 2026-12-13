/**
 * Episode states that arrived before their episode exists locally: restored backup states
 * for feeds that failed or no longer list the episode, and gPodder actions for episodes not
 * fetched yet. They are stored and applied when a refresh or subscribe inserts the episode,
 * and backup snapshots keep them so a rewrite never drops them.
 */

import { Episode } from '../../models/types';
import { isImportedMediaFeedUrl, normalizeFeedUrl } from '../utils/formatters';
import { BackupEpisodeState, normalizeBackupEpisodeState } from './backupValidation';
import {
  applyRemoteActions,
  gpodderEpisodeUrlKey,
  gpodderGuidKey,
  GPodderRemoteEpisodeAction,
  parseGPodderTimestamp,
  RemoteActionContext,
} from './gpodderSync';

export type PendingStateSource = 'restore' | 'gpodder';

/** A backed-up episode state; cloud snapshots also carry the revision it was saved with. */
export type RestoredEpisodeState = BackupEpisodeState & { updatedAt?: number };

export interface PendingEpisodeState {
  key: string;
  source: PendingStateSource;
  /** Normalized feed URL of the show the state belongs to. */
  podcastFeedUrl: string;
  createdAt: number;
  /** Sync revision a restored state carries when it is finally applied. */
  revision: number;
  restore?: RestoredEpisodeState;
  action?: GPodderRemoteEpisodeAction;
}

const DAY_MS = 86_400_000;
export const PENDING_RESTORE_MAX_AGE_MS = 180 * DAY_MS;
export const PENDING_GPODDER_MAX_AGE_MS = 30 * DAY_MS;
export const MAX_PENDING_GPODDER_ROWS = 2000;

export function episodeStateKey(feedUrl: string, guid: string): string {
  return `${normalizeFeedUrl(feedUrl)}::${guid}`;
}

/** Splits states into those whose episode exists now and those that must wait. */
export function partitionEpisodeStates<S extends { podcastFeedUrl: string; guid: string }>(
  states: S[],
  episodes: Episode[],
  feedUrlByPodcastId: Map<string, string>
): { apply: { episode: Episode; state: S }[]; pending: S[] } {
  const episodeByKey = new Map<string, Episode>();
  for (const ep of episodes) {
    const feedUrl = feedUrlByPodcastId.get(ep.podcastId);
    if (feedUrl) episodeByKey.set(episodeStateKey(feedUrl, ep.guid), ep);
  }
  const apply: { episode: Episode; state: S }[] = [];
  const pending: S[] = [];
  for (const state of states) {
    const episode = episodeByKey.get(episodeStateKey(state.podcastFeedUrl, state.guid));
    if (episode) apply.push({ episode, state });
    else pending.push(state);
  }
  return { apply, pending };
}

/**
 * Validates states read from a backup file; malformed entries are dropped. So are imported
 * media, which an older backup may carry: they are local files, so the restore neither applies
 * them nor keeps them pending.
 */
export function normalizeRestoredStates(raw: unknown[]): RestoredEpisodeState[] {
  const states: RestoredEpisodeState[] = [];
  for (const entry of raw) {
    const state = normalizeBackupEpisodeState(entry);
    if (!state || isImportedMediaFeedUrl(state.podcastFeedUrl)) continue;
    const updatedAt = (entry as { updatedAt?: unknown }).updatedAt;
    states.push(typeof updatedAt === 'number' ? { ...state, updatedAt } : state);
  }
  return states;
}

/**
 * Restore is an authoritative replace of the user-owned fields. The revision is the
 * state's own (cloud snapshots) or the restore time, and never moves backwards.
 */
export function applyRestoredState(
  ep: Episode,
  st: RestoredEpisodeState,
  fallbackRevision: number
): Episode {
  return {
    ...ep,
    positionMs: st.positionMs,
    isPlayed: st.isPlayed,
    playedAt: st.playedAt,
    isStarred: st.isStarred,
    bookmarks: st.bookmarks,
    updatedAt: Math.max(ep.updatedAt ?? 0, st.updatedAt ?? fallbackRevision),
  };
}

export function pendingFromRestoreStates(
  states: RestoredEpisodeState[],
  fallbackRevision: number,
  nowMs: number
): PendingEpisodeState[] {
  return states.map((state) => {
    const podcastFeedUrl = normalizeFeedUrl(state.podcastFeedUrl);
    return {
      key: `restore::${episodeStateKey(podcastFeedUrl, state.guid)}`,
      source: 'restore',
      podcastFeedUrl,
      createdAt: nowMs,
      revision: state.updatedAt ?? fallbackRevision,
      restore: { ...state, podcastFeedUrl },
    };
  });
}

function gpodderPendingKey(action: GPodderRemoteEpisodeAction): string {
  return action.guid
    ? `gpodder::${gpodderGuidKey(action.podcast, action.guid)}`
    : `gpodder::${gpodderEpisodeUrlKey(action.podcast, action.episode)}`;
}

/**
 * One pending row per episode key: the newest action wins, also against a stored row, since
 * a peer that was offline can upload an older action later. Keeps the first-seen time.
 */
export function pendingFromGPodderActions(
  actions: GPodderRemoteEpisodeAction[],
  previous: PendingEpisodeState[],
  nowMs: number
): PendingEpisodeState[] {
  const previousByKey = new Map(previous.map((p) => [p.key, p]));
  const byKey = new Map<string, PendingEpisodeState>();
  for (const action of actions) {
    const key = gpodderPendingKey(action);
    const prev = byKey.get(key)?.action ?? previousByKey.get(key)?.action;
    const ts = parseGPodderTimestamp(action.timestamp);
    if (prev && parseGPodderTimestamp(prev.timestamp) > ts) continue;
    byKey.set(key, {
      key,
      source: 'gpodder',
      podcastFeedUrl: normalizeFeedUrl(action.podcast),
      createdAt: previousByKey.get(key)?.createdAt ?? nowMs,
      revision: ts,
      action,
    });
  }
  return [...byKey.values()];
}

function rekeyToFeed(p: PendingEpisodeState, feedUrl: string): PendingEpisodeState {
  if (p.restore) {
    const restore = { ...p.restore, podcastFeedUrl: feedUrl };
    const key = `restore::${episodeStateKey(feedUrl, restore.guid)}`;
    return { ...p, key, podcastFeedUrl: feedUrl, restore };
  }
  const action = p.action ? { ...p.action, podcast: feedUrl } : undefined;
  const key = action ? gpodderPendingKey(action) : p.key;
  return { ...p, key, podcastFeedUrl: feedUrl, action };
}

/**
 * Re-keys the rows of a show whose feed moved, so they still apply to its new address. A
 * row already waiting under the new address wins unless the moved one is newer.
 */
export function movePendingStatesToFeed(
  pending: PendingEpisodeState[],
  oldFeedUrl: string,
  newFeedUrl: string
): { moved: PendingEpisodeState[]; removedKeys: string[] } {
  const from = normalizeFeedUrl(oldFeedUrl);
  const to = normalizeFeedUrl(newFeedUrl);
  const rows = pending.filter((p) => p.podcastFeedUrl === from);
  const revisionAtDestination = new Map(
    pending.filter((p) => p.podcastFeedUrl === to).map((p) => [p.key, p.revision])
  );
  const moved = rows
    .map((p) => rekeyToFeed(p, to))
    .filter((p) => p.revision > (revisionAtDestination.get(p.key) ?? -Infinity));
  return { moved, removedKeys: rows.map((p) => p.key) };
}

/** Expires old rows and caps the gPodder backlog (newest kept). */
export function prunePendingStates(
  pending: PendingEpisodeState[],
  nowMs: number
): PendingEpisodeState[] {
  const fresh = pending.filter((p) => {
    const maxAge =
      p.source === 'restore' ? PENDING_RESTORE_MAX_AGE_MS : PENDING_GPODDER_MAX_AGE_MS;
    return nowMs - p.createdAt <= maxAge;
  });
  const gpodder = fresh
    .filter((p) => p.source === 'gpodder')
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, MAX_PENDING_GPODDER_ROWS);
  return [...fresh.filter((p) => p.source === 'restore'), ...gpodder];
}

/**
 * Restored states still waiting for their episode, for backup snapshots (JSON and cloud). A
 * state with no revision of its own keeps the one it was given, so a later restore of that
 * backup does not stamp it newer than a peer's state.
 */
export function pendingRestoreStates(pending: PendingEpisodeState[]): RestoredEpisodeState[] {
  const states: RestoredEpisodeState[] = [];
  for (const p of pending) {
    if (p.restore) states.push({ ...p.restore, updatedAt: p.restore.updatedAt ?? p.revision });
  }
  return states;
}

function applyPendingRestores(
  entries: PendingEpisodeState[],
  episodes: Episode[],
  feedUrlByPodcastId: Map<string, string>
): { changed: Map<string, Episode>; consumedKeys: string[] } {
  const states = entries.map((entry) => ({ ...entry.restore!, entry }));
  const { apply } = partitionEpisodeStates(states, episodes, feedUrlByPodcastId);
  const changed = new Map<string, Episode>();
  const consumedKeys: string[] = [];
  for (const { episode, state } of apply) {
    consumedKeys.push(state.entry.key);
    if (state.entry.revision < (episode.updatedAt ?? 0)) continue;
    changed.set(episode.id, applyRestoredState(episode, state, state.entry.revision));
  }
  return { changed, consumedKeys };
}

/**
 * Applies pending rows whose episode now exists. Restored states apply unless the episode
 * has a newer local edit; gPodder actions use the normal last-write-wins rule.
 */
export function resolvePendingStates(
  pending: PendingEpisodeState[],
  episodes: Episode[],
  ctx: RemoteActionContext
): { changed: Episode[]; consumedKeys: string[] } {
  const restores = applyPendingRestores(
    pending.filter((p) => p.restore),
    episodes,
    ctx.feedUrlByPodcastId
  );
  const afterRestore = episodes.map((ep) => restores.changed.get(ep.id) ?? ep);
  const gpodderRows = pending.filter((p) => p.action);
  const { changed, unmatched } = applyRemoteActions(
    afterRestore,
    gpodderRows.map((p) => p.action!),
    ctx
  );
  const stillWaiting = new Set(unmatched);
  const consumedKeys = [
    ...restores.consumedKeys,
    ...gpodderRows.filter((p) => !stillWaiting.has(p.action!)).map((p) => p.key),
  ];
  const changedById = new Map(restores.changed);
  for (const ep of changed) changedById.set(ep.id, ep);
  return { changed: [...changedById.values()], consumedKeys };
}

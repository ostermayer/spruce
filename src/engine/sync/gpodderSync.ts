/**
 * AntennaPod-compatible gPodder v2 / Nextcloud GPodderSync Client (optional secondary sync)
 * + Strictly Validated Full Pine JSON Backup / Restore serializer.
 *
 * Fixes applied from multi-model audits:
 *  - Explicit serverType ('gpodder' | 'nextcloud') & exact Nextcloud write endpoints
 *    (`/subscription_change/create`, `/episode_action/create`)
 *  - Enforces HTTPS for Basic Auth credentials
 *  - Timeout on all sync requests
 *  - Separate subscription and action cursors + explicit per-step success flags so
 *    failed uploads are NEVER silently marked synced or discarded
 *  - Strict schema validation on backup restore before any mutation occurs
 */

import { isRestoredCopy } from '../notes/archiveIdentity';
import { backupSubscriptions, type DeferredSubscription, shareablePendingStates, shareablePlaylists, syncsAsSubscription } from '../library/hiddenShows';
import {
  Episode,
  GlobalSettings,
  GPodderSyncConfig,
  Playlist,
  Podcast,
  SyncEpisodeAction,
} from '../../models/types';
import {
  buildBasicAuthHeader,
  isImportedMediaFeedUrl,
  normalizeFeedUrl,
} from '../utils/formatters';
import {
  backupPodcastRecord,
  hasBlankFeedAddress,
  listedPodcastId,
  MAX_TIME_AHEAD_MS,
  normalizeBackupEpisodeState,
  normalizeBackupPlaylist,
  normalizeBackupPodcast,
  normalizeBackupSettings,
  type RestoredSettings,
} from './backupValidation';
import { hasUserEpisodeState } from './pearSyncModel';

export interface GPodderSubscriptionDelta {
  add: string[];
  remove: string[];
  timestamp: number;
}

export interface GPodderRemoteEpisodeAction {
  podcast: string;
  episode: string;
  guid?: string;
  action: 'play' | 'download' | 'delete' | 'new';
  timestamp: string;
  started?: number;
  position?: number;
  total?: number;
}

export interface GPodderSyncResult {
  addedFeedUrls: string[];
  removedFeedUrls: string[];
  remoteActions: GPodderRemoteEpisodeAction[];
  subscriptionsPushed: boolean;
  actionsUploadedIds: string[];
  /** Exact rows to retire, including local copies and permanent server rejections. */
  actionsUploaded: SyncEpisodeAction[];
  subscriptionsTimestamp: number;
  actionsTimestamp: number;
}

const SYNC_TIMEOUT_MS = 20_000;

async function fetchSyncWithTimeout(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SYNC_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (controller.signal.aborted) {
      throw new Error('Sync server request timed out.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export function canonicalizeGPodderServerUrl(rawUrl: string): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(withProto);
    const normPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${normPath}`;
  } catch {
    return withProto.replace(/\/+$/, '').toLowerCase();
  }
}

export const gpodderIdentityKey = (g: GPodderSyncConfig): string =>
  `${canonicalizeGPodderServerUrl(g.serverUrl)}|${(g.username ?? '').trim()}`;

function normalizeServerBase(serverUrl: string): string {
  const trimmed = serverUrl.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return trimmed;
}

function requireHttpsForAuth(baseUrl: string): void {
  if (!baseUrl.startsWith('https://')) {
    throw new Error('Sync server must use HTTPS when sending credentials.');
  }
}

function getEndpoints(config: GPodderSyncConfig) {
  const root = normalizeServerBase(config.serverUrl);
  const isNextcloud =
    config.serverType === 'nextcloud' || root.includes('/apps/gpoddersync');

  if (isNextcloud) {
    const base = root.includes('/apps/gpoddersync')
      ? root
      : `${root}/index.php/apps/gpoddersync`;
    return {
      isNextcloud: true,
      authCheckUrl: `${base}/subscriptions?since=0`,
      subsGetUrl: `${base}/subscriptions`,
      subsPostUrl: `${base}/subscription_change/create`,
      actionsGetUrl: `${base}/episode_action`,
      actionsPostUrl: `${base}/episode_action/create`,
    };
  }

  const user = encodeURIComponent(config.username);
  const dev = encodeURIComponent(config.deviceId || 'pine-mobile');
  return {
    isNextcloud: false,
    authCheckUrl: `${root}/api/2/auth/${user}/login.json`,
    subsGetUrl: `${root}/api/2/subscriptions/${user}/${dev}.json`,
    subsPostUrl: `${root}/api/2/subscriptions/${user}/${dev}.json`,
    actionsGetUrl: `${root}/api/2/episodes/${user}.json`,
    actionsPostUrl: `${root}/api/2/episodes/${user}.json`,
  };
}

export async function testGPodderConnection(
  config: GPodderSyncConfig,
  password: string
): Promise<{ ok: boolean; message: string }> {
  if (!config.serverUrl || !config.username || !password) {
    return { ok: false, message: 'Server URL, username, and password are required.' };
  }

  const root = normalizeServerBase(config.serverUrl);
  if (!root.startsWith('https://')) {
    return { ok: false, message: 'Sync server URL must use https://.' };
  }

  const auth = buildBasicAuthHeader(config.username, password)!;
  const endpoints = getEndpoints(config);

  try {
    const res = await fetchSyncWithTimeout(endpoints.authCheckUrl, {
      method: endpoints.isNextcloud ? 'GET' : 'POST',
      headers: {
        Authorization: auth,
        Accept: 'application/json',
      },
    });

    if (res.ok) {
      return { ok: true, message: 'Connected successfully to sync server.' };
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, message: `Invalid username or password (HTTP ${res.status}).` };
    }
    return { ok: false, message: `Server returned HTTP ${res.status}.` };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : 'Network error connecting to sync server.',
    };
  }
}

// gpodder.net drops malformed rows with 400/422; any other failure is transient and retried.
const PERMANENT_ACTION_REJECTIONS = new Set([400, 422]);

// Older phones can supply a local file URL even when the server drops the GUID.
export function isLocalGPodderEpisode(guid: string | undefined, episodeUrl: string): boolean {
  return (typeof guid === 'string' && isRestoredCopy({ guid: guid.trim() })) ||
    (typeof episodeUrl === 'string' && /^file:\/\//i.test(episodeUrl.trim()));
}

/** Play-only fields make gpodder.net silently discard `new`, `download` and `delete` actions. */
export function toGPodderPayload(action: SyncEpisodeAction, deviceId: string) {
  if (isLocalGPodderEpisode(action.guid, action.episodeUrl)) return null;
  const base = {
    podcast: action.podcastUrl,
    episode: action.episodeUrl,
    guid: action.guid,
    device: deviceId,
    action: action.action,
    timestamp: action.timestamp,
  };
  if (action.action !== 'play') return base;
  return { ...base, started: action.started, position: action.position, total: action.total };
}

type GPodderPayload = NonNullable<ReturnType<typeof toGPodderPayload>>;

async function postEpisodeActions(
  url: string,
  headers: Record<string, string>,
  payloads: GPodderPayload[]
): Promise<Response> {
  const res = await fetchSyncWithTimeout(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payloads),
  });
  // Do NOT advance the pull cursor from a POST response — only GET pulls move it.
  await res.text().catch(() => {});
  return res;
}

/**
 * Retires local rows from older versions without posting them, even on individual retries.
 * A permanently rejected batch is retried row by row so one bad row cannot block the queue.
 */
async function uploadEpisodeActions(
  url: string,
  headers: Record<string, string>,
  actions: SyncEpisodeAction[],
  deviceId: string
): Promise<SyncEpisodeAction[]> {
  const settled = new Set<SyncEpisodeAction>();
  const batch: { action: SyncEpisodeAction; payload: GPodderPayload }[] = [];
  for (const action of actions) {
    const payload = toGPodderPayload(action, deviceId);
    if (payload) batch.push({ action, payload });
    else settled.add(action);
  }
  if (batch.length === 0) return actions;
  const res = await postEpisodeActions(url, headers, batch.map(row => row.payload));
  if (res.ok) return actions;
  if (!PERMANENT_ACTION_REJECTIONS.has(res.status)) {
    throw new Error(`Episode action upload failed (HTTP ${res.status})`);
  }
  if (batch.length === 1) return actions;
  for (const { action, payload } of batch) {
    const single = await postEpisodeActions(url, headers, [payload]);
    if (!single.ok && !PERMANENT_ACTION_REJECTIONS.has(single.status)) break;
    settled.add(action);
  }
  return actions.filter(action => settled.has(action));
}

export async function performGPodderSync(
  config: GPodderSyncConfig,
  password: string,
  localAddedFeedUrls: string[],
  localRemovedFeedUrls: string[],
  pendingActions: SyncEpisodeAction[],
  options?: { allowWhenDisabled?: boolean }
): Promise<GPodderSyncResult> {
  if (
    (!config.enabled && !options?.allowWhenDisabled) ||
    !config.serverUrl ||
    !config.username ||
    !password
  ) {
    throw new Error('Sync credentials are not configured.');
  }

  const root = normalizeServerBase(config.serverUrl);
  requireHttpsForAuth(root);

  const auth = buildBasicAuthHeader(config.username, password)!;
  const endpoints = getEndpoints(config);
  const headers: Record<string, string> = {
    Authorization: auth,
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };

  let subscriptionsTimestamp = config.lastSubscriptionsTimestamp || 0;
  let actionsTimestamp = config.lastActionsTimestamp || 0;

  // 1. Pull remote subscription delta
  const pullSubsRes = await fetchSyncWithTimeout(
    `${endpoints.subsGetUrl}?since=${subscriptionsTimestamp}`,
    { method: 'GET', headers }
  );
  if (!pullSubsRes.ok) {
    throw new Error(`Subscription pull failed (HTTP ${pullSubsRes.status})`);
  }
  const subDelta = (await pullSubsRes.json()) as Partial<GPodderSubscriptionDelta>;
  const addedFeedUrls = Array.isArray(subDelta.add)
    ? subDelta.add.filter((u): u is string => typeof u === 'string')
    : [];
  const removedFeedUrls = Array.isArray(subDelta.remove)
    ? subDelta.remove.filter((u): u is string => typeof u === 'string')
    : [];
  if (typeof subDelta.timestamp === 'number' && subDelta.timestamp >= subscriptionsTimestamp) {
    subscriptionsTimestamp = subDelta.timestamp;
  }

  // 2. Push local subscription changes — fail loudly if server rejects
  let subscriptionsPushed = false;
  if (localAddedFeedUrls.length > 0 || localRemovedFeedUrls.length > 0) {
    const pushSubsRes = await fetchSyncWithTimeout(endpoints.subsPostUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        add: localAddedFeedUrls,
        remove: localRemovedFeedUrls,
      }),
    });
    if (!pushSubsRes.ok) {
      throw new Error(`Subscription upload failed (HTTP ${pushSubsRes.status})`);
    }
    subscriptionsPushed = true;
    // Do NOT advance pull cursor from POST upload response — only GET pulls advance `subscriptionsTimestamp`
    await pushSubsRes.text().catch(() => {});
  } else {
    subscriptionsPushed = true;
  }

  // 3. Upload episode actions and acknowledge only settled rows.
  const actionsUploaded =
    pendingActions.length > 0
      ? await uploadEpisodeActions(endpoints.actionsPostUrl, headers, pendingActions, config.deviceId)
      : [];
  const actionsUploadedIds = actionsUploaded.map((a) => a.id);

  // 4. Download remote episode actions
  const pullActRes = await fetchSyncWithTimeout(
    `${endpoints.actionsGetUrl}?since=${actionsTimestamp}`,
    { method: 'GET', headers }
  );
  if (!pullActRes.ok) {
    throw new Error(`Episode action pull failed (HTTP ${pullActRes.status})`);
  }
  const actData = (await pullActRes.json()) as {
    actions?: GPodderRemoteEpisodeAction[];
    timestamp?: number;
  };
  const remoteActions = Array.isArray(actData.actions) ? actData.actions : [];
  if (typeof actData.timestamp === 'number' && actData.timestamp >= actionsTimestamp) {
    actionsTimestamp = actData.timestamp;
  }

  return {
    addedFeedUrls,
    removedFeedUrls,
    remoteActions,
    subscriptionsPushed,
    actionsUploadedIds,
    actionsUploaded,
    subscriptionsTimestamp,
    actionsTimestamp,
  };
}

// ── Pure gPodder action model (apply, acks, credentials) ───────────────────

const EXPLICIT_ZONE_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i;
const STATE_ACTIONS: ReadonlySet<GPodderRemoteEpisodeAction['action']> = new Set(['play', 'new']);
const MS_PER_SECOND = 1000;

/** gPodder servers send UTC date-times without a zone; `Date.parse` would read them as local time. */
export function parseGPodderTimestamp(raw: string | undefined): number {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return 0;
  const needsUtcSuffix = trimmed.includes('T') && !EXPLICIT_ZONE_RE.test(trimmed);
  const parsed = Date.parse(needsUtcSuffix ? `${trimmed}Z` : trimmed);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** The zone-less UTC form the gPodder API documents. */
export function formatGPodderTimestamp(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, '');
}

export function gpodderGuidKey(podcastUrl: string, guid: string): string {
  return `${normalizeFeedUrl(podcastUrl)}::${guid}`;
}

export function gpodderEpisodeUrlKey(podcastUrl: string, episodeUrl: string): string {
  return `${normalizeFeedUrl(podcastUrl)}::${normalizeFeedUrl(episodeUrl)}`;
}

export interface LatestStateActions {
  byGuid: Map<string, GPodderRemoteEpisodeAction>;
  byEpisodeUrl: Map<string, GPodderRemoteEpisodeAction>;
}

function keepNewer(
  index: Map<string, GPodderRemoteEpisodeAction>,
  key: string,
  action: GPodderRemoteEpisodeAction
): void {
  const prev = index.get(key);
  if (!prev || parseGPodderTimestamp(action.timestamp) >= parseGPodderTimestamp(prev.timestamp)) {
    index.set(key, action);
  }
}

/**
 * Indexes the newest play/new action per episode. Download and delete actions carry no
 * playback state, so a later one must not hide an earlier position.
 */
export function selectLatestStateActions(
  actions: GPodderRemoteEpisodeAction[]
): LatestStateActions {
  const byGuid = new Map<string, GPodderRemoteEpisodeAction>();
  const byEpisodeUrl = new Map<string, GPodderRemoteEpisodeAction>();
  for (const action of actions) {
    if (!action?.podcast || !STATE_ACTIONS.has(action.action)) continue;
    if (isLocalGPodderEpisode(action.guid, action.episode)) continue;
    if (action.guid) keepNewer(byGuid, gpodderGuidKey(action.podcast, action.guid), action);
    if (action.episode) {
      keepNewer(byEpisodeUrl, gpodderEpisodeUrlKey(action.podcast, action.episode), action);
    }
  }
  return { byGuid, byEpisodeUrl };
}

export interface RemoteActionContext {
  feedUrlByPodcastId: Map<string, string>;
  markPlayedThresholdPercent: number;
  /** The episode playing right now keeps its live position. */
  playingEpisodeId: string | null;
  nowMs: number;
}

function stateFromRemoteAction(
  ep: Episode,
  action: GPodderRemoteEpisodeAction,
  ctx: RemoteActionContext
): Episode | null {
  const remoteTs = parseGPodderTimestamp(action.timestamp);
  const localTs = ep.updatedAt || ep.playedAt || 0;
  if (remoteTs > 0 && localTs > remoteTs) return null;
  const revision = remoteTs || ctx.nowMs;
  if (action.action === 'new') {
    return { ...ep, isPlayed: false, playedAt: undefined, positionMs: 0, updatedAt: revision };
  }
  if (typeof action.position !== 'number') return null;
  const positionMs = action.position * MS_PER_SECOND;
  const totalMs = action.total ? action.total * MS_PER_SECOND : ep.durationMs;
  const isPlayed = totalMs > 0 && positionMs / totalMs >= ctx.markPlayedThresholdPercent / 100;
  return {
    ...ep,
    positionMs,
    isPlayed,
    // An unplayed episode has no played time, as a local Mark Unplayed leaves it.
    playedAt: isPlayed ? revision : undefined,
    updatedAt: revision,
  };
}

/**
 * Applies the newest remote play/new action to each matching episode (last write wins).
 * Actions with no local episode yet come back as `unmatched` so they can wait for a refresh.
 */
export function applyRemoteActions(
  episodes: Episode[],
  actions: GPodderRemoteEpisodeAction[],
  ctx: RemoteActionContext
): { changed: Episode[]; unmatched: GPodderRemoteEpisodeAction[] } {
  const latest = selectLatestStateActions(actions);
  const matched = new Set<GPodderRemoteEpisodeAction>();
  const changed: Episode[] = [];
  for (const ep of episodes) {
    const feedUrl = ctx.feedUrlByPodcastId.get(ep.podcastId);
    if (!feedUrl) continue;
    const action =
      latest.byGuid.get(gpodderGuidKey(feedUrl, ep.guid)) ??
      latest.byEpisodeUrl.get(gpodderEpisodeUrlKey(feedUrl, ep.mediaUrl));
    if (!action) continue;
    matched.add(action);
    if (ep.id === ctx.playingEpisodeId) continue;
    const updated = stateFromRemoteAction(ep, action, ctx);
    if (updated) changed.push(updated);
  }
  const candidates = new Set([...latest.byGuid.values(), ...latest.byEpisodeUrl.values()]);
  const unmatched = [...candidates].filter((a) => !matched.has(a));
  return { changed, unmatched };
}

/**
 * Builds one queued state action. Play actions coalesce per episode; position fields are
 * sent only for `play` (gpodder.net discards other actions that carry them).
 */
export function buildGPodderStateAction(params: {
  podcast: Podcast;
  episode: Episode;
  action: SyncEpisodeAction['action'];
  id: string;
  nowMs: number;
  startedSec?: number;
  positionSec?: number;
  totalSec?: number;
}): SyncEpisodeAction | null {
  if (isLocalGPodderEpisode(params.episode.guid, params.episode.mediaUrl)) return null;
  const isPlay = params.action === 'play';
  return {
    id: params.id,
    podcastUrl: params.podcast.feedUrl,
    episodeUrl: params.episode.mediaUrl,
    guid: params.episode.guid,
    action: params.action,
    timestamp: formatGPodderTimestamp(params.nowMs),
    started: isPlay ? params.startedSec : undefined,
    position: isPlay ? params.positionSec : undefined,
    total: isPlay ? params.totalSec : undefined,
    synced: false,
  };
}

/** A kept point follows new, so a pull (including our own echo) sees the position last. */
export function buildPlayedStateActions(
  changed: Episode[],
  podcastById: Map<string, Podcast>,
  played: boolean,
  nowMs: number
): SyncEpisodeAction[] {
  const actions: (SyncEpisodeAction | null)[] = [];
  for (const episode of changed) {
    const podcast = podcastById.get(episode.podcastId);
    if (!podcast || !syncsAsSubscription(podcast)) continue;
    const totalSec = Math.round((episode.durationMs || 0) / MS_PER_SECOND);
    actions.push(
      buildGPodderStateAction({
        podcast,
        episode,
        action: played ? 'play' : 'new',
        id: `sync_${played ? 'play' : 'new'}_${episode.id}`,
        nowMs,
        startedSec: 0,
        positionSec: totalSec,
        totalSec,
      })
    );
    if (!played && episode.positionMs > 0) {
      actions.push(buildGPodderStateAction({
        podcast, episode, action: 'play', id: `sync_play_${episode.id}`, nowMs, startedSec: 0,
        positionSec: Math.round(episode.positionMs / MS_PER_SECOND), totalSec,
      }));
    }
  }
  return actions.filter(action => action !== null);
}

function ackKey(action: SyncEpisodeAction): string {
  return `${action.id}|${action.timestamp}|${action.action}|${action.position ?? ''}`;
}

/** Removes only the exact settled rows. A newer row with the same id stays queued. */
export function pruneAcknowledgedActions(
  queue: SyncEpisodeAction[],
  acknowledged: SyncEpisodeAction[]
): SyncEpisodeAction[] {
  const acked = new Set(acknowledged.map(ackKey));
  return queue.filter((a) => !acked.has(ackKey(a)));
}

/**
 * Feeds to subscribe this sync: earlier failed adds plus the new remote adds, minus
 * anything removed remotely since. A failed add is older than a local unsubscribe still
 * waiting to upload, so that unsubscribe cancels the retry. Failed ones stay pending.
 */
export function planRemoteAdds(
  pendingAdds: string[],
  pulledAdds: string[],
  removedFeedUrls: string[],
  localRemovedFeedUrls: string[] = []
): string[] {
  const removed = new Set(removedFeedUrls.map(normalizeFeedUrl));
  const locallyRemoved = new Set(localRemovedFeedUrls.map(normalizeFeedUrl));
  const retries = pendingAdds.filter((url) => !locallyRemoved.has(normalizeFeedUrl(url)));
  const planned = new Set<string>();
  for (const url of [...retries, ...pulledAdds]) {
    const norm = normalizeFeedUrl(url);
    if (!removed.has(norm)) planned.add(norm);
  }
  return [...planned];
}

/**
 * Where a show added by an incremental gPodder pull starts its "Newest only" backlog: the
 * previous sync, because the server sends only URLs and the add happened after that.
 * Undefined ("now") for the first pull, which is a library import like OPML, and for a
 * missing or future previous sync time.
 */
export function gpodderAddSubscribedAt(
  account: Pick<GPodderSyncConfig, 'lastSubscriptionsTimestamp' | 'lastSyncedAt'>,
  nowMs: number
): number | undefined {
  // A restored account can hold any value here: only a real past time anchors.
  const { lastSyncedAt } = account;
  const isIncremental = isPositiveTime(account.lastSubscriptionsTimestamp);
  return isIncremental && isPositiveTime(lastSyncedAt) && lastSyncedAt <= nowMs
    ? lastSyncedAt
    : undefined;
}

/** A gPodder add that failed; the next sync retries it from the same backlog anchor. */
export interface GPodderPendingAdd {
  feedUrl: string;
  /** Missing in the URL-only format older builds stored: the retry takes the current anchor. */
  backlogAnchor?: number;
}

function isPositiveTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Stored pending adds of one account. URLs stay a plain list, so an older build still reads
 * them; anchors sit beside them by URL.
 */
export function serializeGPodderPendingAdds(
  identityKey: string,
  adds: readonly GPodderPendingAdd[]
): string {
  const anchors: Record<string, number> = {};
  for (const add of adds) {
    if (isPositiveTime(add.backlogAnchor)) anchors[add.feedUrl] = add.backlogAnchor;
  }
  return JSON.stringify({ identity: identityKey, urls: adds.map((add) => add.feedUrl), anchors });
}

/** Reads both the URL-only format of older builds and the one with anchors. */
export function parseGPodderPendingAdds(stored: unknown, identityKey: string): GPodderPendingAdd[] {
  if (!stored || typeof stored !== 'object') return [];
  const { identity, urls, anchors } = stored as Record<string, unknown>;
  if (identity !== identityKey || !Array.isArray(urls)) return [];
  const anchorByUrl =
    anchors && typeof anchors === 'object' ? (anchors as Record<string, unknown>) : {};
  return urls
    .filter((url): url is string => typeof url === 'string')
    .map((feedUrl) => {
      const anchor = anchorByUrl[feedUrl];
      return isPositiveTime(anchor) ? { feedUrl, backlogAnchor: anchor } : { feedUrl };
    });
}

/**
 * `planRemoteAdds` with each add's backlog anchor. Only a retry that no local unsubscribe
 * cancelled keeps its stored anchor; a fresh add of the same URL takes the current one.
 */
export function planAnchoredRemoteAdds(
  pendingAdds: readonly GPodderPendingAdd[],
  pulledAdds: string[],
  removedFeedUrls: string[],
  localRemovedFeedUrls: string[],
  currentAnchor: number | undefined
): GPodderPendingAdd[] {
  const locallyRemoved = new Set(localRemovedFeedUrls.map(normalizeFeedUrl));
  const retries = pendingAdds.filter((add) => !locallyRemoved.has(normalizeFeedUrl(add.feedUrl)));
  const retryUrls = retries.map((add) => add.feedUrl);
  const planned = planRemoteAdds(retryUrls, pulledAdds, removedFeedUrls);
  return withBacklogAnchors(planned, retries, currentAnchor);
}

/** Each planned add with its backlog anchor: a retry keeps the one it was first tried with. */
export function withBacklogAnchors(
  planned: readonly string[],
  pendingAdds: readonly GPodderPendingAdd[],
  currentAnchor: number | undefined
): GPodderPendingAdd[] {
  const stored = new Map<string, number>();
  for (const add of pendingAdds) {
    if (isPositiveTime(add.backlogAnchor)) {
      stored.set(normalizeFeedUrl(add.feedUrl), add.backlogAnchor);
    }
  }
  const fallback = isPositiveTime(currentAnchor) ? currentAnchor : undefined;
  return planned.map((feedUrl) => ({
    feedUrl,
    backlogAnchor: stored.get(normalizeFeedUrl(feedUrl)) ?? fallback,
  }));
}

/** Single-flight wrapper: a call while a run is in flight joins that run. */
export function createSingleFlight<T>(): (task: () => Promise<T>) => Promise<T> {
  let inFlight: Promise<T> | null = null;
  return (task) => {
    if (inFlight) return inFlight;
    const run = Promise.resolve()
      .then(task)
      .finally(() => {
        inFlight = null;
      });
    inFlight = run;
    return run;
  };
}

/**
 * Full Pine JSON Backup format (strictly validated on restore).
 */
export interface PineBackupPayload {
  schemaVersion: 1;
  exportedAt: string;
  app: 'Spruce' | 'Pine Podcast Player';
  settings: GlobalSettings;
  podcasts: Podcast[];
  playlists: Playlist[];
  episodeStates: Array<{
    podcastFeedUrl: string;
    guid: string;
    title?: string;
    positionMs: number;
    durationMs?: number;
    isPlayed: boolean;
    playedAt?: number;
    isStarred: boolean;
    bookmarks: Episode['bookmarks'];
    /** The state's sync revision, so a restore never beats a newer peer state. */
    updatedAt?: number;
  }>;
}

export type PineBackupEpisodeState = PineBackupPayload['episodeStates'][number];

export function serializePineBackup(
  settings: GlobalSettings,
  podcasts: Podcast[],
  episodes: Episode[],
  playlists: Playlist[],
  pendingStates: PineBackupEpisodeState[] = [],
  deferred: DeferredSubscription[] = []
): string {
  // As in the cloud backup, imported media stay on this device.
  const feedUrlByPodcastId = new Map<string, string>();
  for (const p of podcasts) {
    if (!syncsAsSubscription(p) || isImportedMediaFeedUrl(p.feedUrl)) continue;
    feedUrlByPodcastId.set(p.id, normalizeFeedUrl(p.feedUrl));
  }

  const sanitizedSettings: GlobalSettings = {
    ...settings,
    pearSync: {
      ...settings.pearSync,
      hasSyncKey: false,
      enabled: false,
    },
    gpodder: {
      ...settings.gpodder,
      hasPassword: false,
    },
  };

  const sanitizedPodcasts = backupSubscriptions(podcasts, deferred).map(backupPodcastRecord);

  // The same filter as the cloud backup, so an explicit Mark Unplayed is kept.
  const episodeStates: PineBackupEpisodeState[] = episodes
    .filter(hasUserEpisodeState)
    .map((ep) => ({
      podcastFeedUrl: feedUrlByPodcastId.get(ep.podcastId) ?? '',
      guid: ep.guid,
      title: ep.title,
      positionMs: ep.positionMs,
      durationMs: ep.durationMs,
      isPlayed: ep.isPlayed,
      playedAt: ep.playedAt,
      isStarred: ep.isStarred,
      bookmarks: ep.bookmarks,
      updatedAt: ep.updatedAt,
    }))
    .filter((s) => Boolean(s.podcastFeedUrl));
  const liveKeys = new Set(episodeStates.map((st) => `${st.podcastFeedUrl}::${st.guid}`));
  // States still waiting for their episode (or show) to appear must survive a re-export.
  for (const pending of shareablePendingStates(pendingStates, podcasts, deferred)) {
    const feedUrl = normalizeFeedUrl(pending.podcastFeedUrl);
    if (isImportedMediaFeedUrl(feedUrl) || liveKeys.has(`${feedUrl}::${pending.guid}`)) continue;
    episodeStates.push({ ...pending, podcastFeedUrl: feedUrl });
  }

  const payload: PineBackupPayload = {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    app: 'Spruce',
    settings: sanitizedSettings,
    podcasts: sanitizedPodcasts,
    playlists: shareablePlaylists(playlists, podcasts, episodes, 'backup', deferred),
    episodeStates,
  };

  return JSON.stringify(payload, null, 2);
}

/** A parsed backup file, with the podcast ids as the file listed them. */
export interface ParsedPineBackup extends Omit<PineBackupPayload, 'settings'> {
  /** Normalized; `textSizes` only when the file has them. */
  settings: RestoredSettings;
  /**
   * Each podcast's id as its record listed it (`listedPodcastId`), else undefined. `podcasts`
   * fills a missing id from the feed, which names the show at that address now, not the
   * backed-up show itself: only a listed id may say the record is a library show.
   */
  listedPodcastIds: (string | undefined)[];
}

/**
 * Validates every required top-level and nested structure before restore begins
 * so truncated or malformed backup files NEVER partially mutate the database.
 */
export function parsePineBackup(jsonText: string, nowMs = Date.now()): ParsedPineBackup {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error('Backup file is not valid JSON.');
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Invalid Spruce backup payload.');
  }

  const obj = parsed as Partial<PineBackupPayload>;
  if (obj.schemaVersion !== 1) {
    throw new Error('Unsupported Spruce backup schema version.');
  }
  if (!obj.settings || typeof obj.settings !== 'object') {
    throw new Error('Backup is missing settings object.');
  }
  if (!Array.isArray(obj.podcasts) || !Array.isArray(obj.playlists)) {
    throw new Error('Backup is missing podcasts or playlists list.');
  }
  if (!Array.isArray(obj.episodeStates)) {
    throw new Error('Backup is missing episodeStates list.');
  }

  // A blank feed address is no show: left out, as the cloud restore leaves it, not the whole file.
  const podcastRecords = obj.podcasts.filter((p) => !hasBlankFeedAddress(p));
  const podcasts = podcastRecords.map((p) => {
    const normalized = normalizeBackupPodcast(p, nowMs);
    if (!normalized) throw new Error('Backup contains an invalid podcast entry.');
    return normalized;
  });
  const playlists = obj.playlists.map((pl, index) => {
    const normalized = normalizeBackupPlaylist(pl, index);
    if (!normalized) throw new Error('Backup contains an invalid playlist entry.');
    return normalized;
  });
  const episodeStates = obj.episodeStates.map((st) => {
    const normalized = normalizeBackupEpisodeState(st);
    if (!normalized) throw new Error('Backup contains an invalid episode state entry.');
    // Keep a plausible revision, so the restore does not stamp the state as newest.
    const updatedAt = (st as { updatedAt?: unknown }).updatedAt;
    return isPositiveTime(updatedAt) && updatedAt <= nowMs + MAX_TIME_AHEAD_MS
      ? { ...normalized, updatedAt }
      : normalized;
  });

  return {
    schemaVersion: 1,
    exportedAt: typeof obj.exportedAt === 'string' ? obj.exportedAt : '',
    app: obj.app === 'Pine Podcast Player' ? 'Pine Podcast Player' : 'Spruce',
    settings: normalizeBackupSettings(obj.settings),
    podcasts,
    playlists,
    episodeStates,
    listedPodcastIds: podcastRecords.map(listedPodcastId),
  };
}

export interface PineBackupSummary {
  exportedAtMs: number | null;
  podcastCount: number;
  playlistCount: number;
  episodeStateCount: number;
}

/** What a restore would replace, for the confirmation prompt. Reads only. */
export function summarizePineBackup(
  backup: Pick<PineBackupPayload, 'exportedAt' | 'podcasts' | 'playlists' | 'episodeStates'>
): PineBackupSummary {
  const exportedAtMs = Date.parse(backup.exportedAt);
  return {
    exportedAtMs: Number.isFinite(exportedAtMs) ? exportedAtMs : null,
    podcastCount: backup.podcasts.filter(syncsAsSubscription).length,
    playlistCount: backup.playlists.length,
    episodeStateCount: backup.episodeStates.length,
  };
}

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

import {
  Episode,
  GlobalSettings,
  GPodderSyncConfig,
  Playlist,
  Podcast,
  SyncEpisodeAction,
} from '../../models/types';
import { buildBasicAuthHeader, normalizeFeedUrl } from '../utils/formatters';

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

  // 3. Upload local episode playback actions — only acknowledge IDs when server returns 2xx
  const actionsUploadedIds: string[] = [];
  if (pendingActions.length > 0) {
    const payload = pendingActions.map((a) => ({
      podcast: a.podcastUrl,
      episode: a.episodeUrl,
      guid: a.guid,
      device: config.deviceId,
      action: a.action,
      timestamp: a.timestamp,
      started: a.started,
      position: a.position,
      total: a.total,
    }));

    const uploadRes = await fetchSyncWithTimeout(endpoints.actionsPostUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    if (!uploadRes.ok) {
      throw new Error(`Episode action upload failed (HTTP ${uploadRes.status})`);
    }
    for (const a of pendingActions) actionsUploadedIds.push(a.id);
    // Do NOT advance pull cursor from POST upload response — only GET pulls advance `actionsTimestamp`
    await uploadRes.text().catch(() => {});
  }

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
    subscriptionsTimestamp,
    actionsTimestamp,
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
  }>;
}

export function serializePineBackup(
  settings: GlobalSettings,
  podcasts: Podcast[],
  episodes: Episode[],
  playlists: Playlist[]
): string {
  const feedUrlByPodcastId = new Map<string, string>();
  for (const p of podcasts) {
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

  const sanitizedPodcasts = podcasts
    .filter((p) => !p.isImportedMedia)
    .map((p) => ({
      ...p,
      feedUrl: normalizeFeedUrl(p.feedUrl),
      settings: {
        ...p.settings,
        hasPassword: false,
      },
    }));

  const episodeStates = episodes
    .filter(
      (ep) =>
        ep.positionMs > 0 ||
        ep.isPlayed ||
        ep.isStarred ||
        ep.bookmarks.length > 0
    )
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
    }))
    .filter((s) => Boolean(s.podcastFeedUrl));

  const payload: PineBackupPayload = {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    app: 'Spruce',
    settings: sanitizedSettings,
    podcasts: sanitizedPodcasts,
    playlists,
    episodeStates,
  };

  return JSON.stringify(payload, null, 2);
}

/**
 * Validates every required top-level and nested structure before restore begins
 * so truncated or malformed backup files NEVER partially mutate the database.
 */
export function parsePineBackup(jsonText: string): PineBackupPayload {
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

  for (const p of obj.podcasts) {
    if (!p || typeof p !== 'object' || typeof p.feedUrl !== 'string' || typeof p.title !== 'string') {
      throw new Error('Backup contains an invalid podcast entry.');
    }
  }
  for (const pl of obj.playlists) {
    if (!pl || typeof pl !== 'object' || typeof pl.id !== 'string' || typeof pl.name !== 'string') {
      throw new Error('Backup contains an invalid playlist entry.');
    }
  }
  for (const st of obj.episodeStates) {
    if (
      !st ||
      typeof st !== 'object' ||
      typeof st.podcastFeedUrl !== 'string' ||
      typeof st.guid !== 'string' ||
      typeof st.positionMs !== 'number'
    ) {
      throw new Error('Backup contains an invalid episode state entry.');
    }
  }

  return obj as PineBackupPayload;
}

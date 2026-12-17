import * as Network from 'expo-network';
import type { Episode, Podcast } from '../../models/types';
import { libraryEpisodeKey, ownsAudioOnlyCopy, restoredCopyArchiveKey } from '../notes/archiveIdentity';
import { computePrivateEpisodeKey, privateSourceUrl, sha256Hex } from '../notes/notesModel';
import { fetchAndParseFeed } from '../parser/feedParser';
import { ColdRefreshDatabase as db, type ColdCheck } from '../storage/database';
import { SecureSecrets } from '../storage/secureSecrets';
import { membershipSubscribedAt } from '../sync/pearSyncModel';
import { normalizeFeedUrl, stableId } from '../utils/formatters';
import { selectDuePodcasts } from './adaptiveScheduler';

const TASK_BUDGET_MS = 20_000;
const FEED_TIMEOUT_MS = 12_000;
const MAX_CONCURRENT_FEEDS = 3;
const MAX_NOTIFIED_PER_SHOW = 512;
const MAX_VALIDATOR_LENGTH = 1024;

type Alerts = {
  permitted: () => Promise<boolean>;
  schedule: (title: string, titles: string[]) => Promise<void>;
  isWarm: () => boolean;
};

// Only a competing alert waits for the notification decision. The real refresh,
// downloads and manual requests never join a cold fetch or inherit its deadline.
const pendingAlerts = new Map<string, Promise<void>>();
let running: Promise<void> | undefined;

type Rows = Awaited<ReturnType<typeof db.episodes>>;

function mediaHash(ep: Episode): string {
  return sha256Hex(JSON.stringify([ep.podcastId, ep.mediaUrl]));
}

// A downloaded-back copy can have only its archive key and a local file URI.
// Use the same feed, private and unambiguous legacy audio keys as Archive.
function restoredMatch(rows: Rows, show: Podcast) {
  const keys = new Set(rows.map(restoredCopyArchiveKey));
  keys.delete(null);
  return (ep: Episode) => {
    if (!keys.size) return false;
    if (keys.has(libraryEpisodeKey(ep, show))) return true;
    const { guid, mediaUrl } = ep;
    const sourceUrl = privateSourceUrl(show.feedUrl, mediaUrl, show.settings.username);
    return keys.has(computePrivateEpisodeKey({ guid, mediaUrl, sourceUrl }).episodeKey) ||
      (ownsAudioOnlyCopy({}, ep) && keys.has(libraryEpisodeKey(ep)));
  };
}

function reservedMatch(state: ColdCheck | undefined, fallbackGuids: ReadonlySet<string>) {
  const ids = new Set(state?.notified);
  const media = new Set(Object.values(state?.mediaHashes ?? {}));
  // guidByMediaUrl applies only to items without a publisher-supplied GUID.
  return (ep: Episode) => ids.has(ep.id) || (fallbackGuids.has(ep.guid) && media.has(mediaHash(ep)));
}

export async function alreadyNotified(
  show: Podcast, episodes: readonly Episode[], fallbackGuids: ReadonlySet<string>
): Promise<Set<string>> {
  // Even a rejected decision may have committed its IDs, or older ones.
  await pendingAlerts.get(show.id)?.catch(() => {});
  const reserved = reservedMatch(await db.read(show.id), fallbackGuids);
  const restored = restoredMatch(await db.episodes(show.id), show);
  return new Set(episodes.filter((e) => reserved(e) || restored(e)).map((e) => e.id));
}

// Once the UI has refreshed, use its newer validators.
function snapshot(p: Podcast): string {
  return stableId('feed', JSON.stringify([
    p.feedUrl, p.subscribedAt, p.settings.username, p.settings.hasPassword,
    p.lastRefreshedAt, p.etag, p.lastModified,
  ]));
}

function subscribed(p: Podcast, removed: Record<string, number>): boolean {
  const deletedAt = removed[normalizeFeedUrl(p.feedUrl)];
  return !p.isImportedMedia && !p.awaitingFirstEpisodes && p.settings.notificationsEnabled === true &&
    (deletedAt === undefined || membershipSubscribedAt(p) > deletedAt);
}

export async function currentSubscription(
  show: Podcast, cold: boolean, settings?: Awaited<ReturnType<typeof db.settings>>
): Promise<Podcast | undefined> {
  const { interval, removed } = settings ?? await db.settings();
  const [live] = await db.podcasts(show.id);
  if (!live || live.subscribedAt !== show.subscribedAt || !subscribed(live, removed)) return;
  if (cold && (snapshot(live) !== snapshot(show) || !selectDuePodcasts([live], interval).length)) return;
  return live;
}

async function checkFeed(
  show: Podcast, alerts: Alerts, signal: AbortSignal, deadline: Promise<void>
): Promise<void> {
  const id = show.id;
  const active = () => !signal.aborted && !alerts.isWarm();
  const stored = await db.episodes(id);
  const previous = await db.read(id);
  const password = show.settings.hasPassword
    ? await SecureSecrets.getPodcastPassword(id)
    : undefined;
  if (!active()) return;
  const settings = await db.settings();
  if (!await currentSubscription(show, true, settings) || !active()) return;
  const base = snapshot(show);
  const validators = previous?.snapshot === base ? previous : show;
  const guidByMediaUrl = new Map(stored.map((e) => [e.media_url, e.guid]));
  if (settings.wifiOnly) {
    // Android cold wakes cannot infer the underlying transport of a VPN.
    const net = await Network.getNetworkStateAsync();
    if (!net.isConnected || !net.isInternetReachable ||
        (net.type !== 'WIFI' && net.type !== 'ETHERNET')) return;
  }
  if (!active()) return;
  const result = await fetchAndParseFeed(show.feedUrl, {
    username: show.settings.username,
    password,
    etag: validators.etag,
    lastModified: validators.lastModified,
    existingPodcastId: id,
    guidByMediaUrl,
    timeoutMs: FEED_TIMEOUT_MS,
    signal,
  });
  const parsed = result.parsed;
  if (!active() || result.notModified || !parsed) return;

  const publish = async () => {
    const rows = await db.episodes(id);
    const known = new Set(rows.map((e) => e.id));
    const restored = restoredMatch(rows, show);
    const reserved = reservedMatch(previous, parsed.fallbackGuids);
    // Keep outstanding IDs even when they disappear from the feed. Only the
    // real refresh can retire them by storing the corresponding episodes.
    const notified = new Set(previous?.notified.filter((key) => !known.has(key)));
    const mediaHashes: Record<string, string> = {};
    for (const key of notified) {
      const hash = previous?.mediaHashes?.[key];
      if (hash) mediaHashes[key] = hash;
    }
    const unseen: string[] = [];
    for (const ep of parsed.episodes) {
      if (known.has(ep.id) || restored(ep)) continue;
      if (!reserved(ep)) {
        if (notified.size >= MAX_NOTIFIED_PER_SHOW) return;
        notified.add(ep.id);
        unseen.push(ep.title);
      }
      if (notified.has(ep.id)) mediaHashes[ep.id] ??= mediaHash(ep);
    }
    if (!active() || !await currentSubscription(show, true) || !active()) return;
    const state: ColdCheck = {
      cursor: previous?.cursor,
      snapshot: base,
      etag: result.etag && result.etag.length <= MAX_VALIDATOR_LENGTH ? result.etag : undefined,
      lastModified: result.lastModified && result.lastModified.length <= MAX_VALIDATOR_LENGTH
        ? result.lastModified : undefined,
      notified: [...notified],
      mediaHashes,
    };
    // Reserve before calling native code. A rejection or timeout there has an
    // unknown outcome, so a reservation is never rolled back or retried.
    if (JSON.stringify(previous) === JSON.stringify(state)) return;
    if (!await db.save(show, previous, state, signal) || !unseen.length || !active()) return;
    if (!await alerts.permitted()) return;
    const latest = await currentSubscription(show, true);
    if (latest && active()) await alerts.schedule(latest.title, unseen);
  };
  const decision = Promise.race([publish(), deadline]);
  pendingAlerts.set(id, decision);
  try {
    await decision;
  } finally {
    pendingAlerts.delete(id);
  }
}

async function sweep(alerts: Alerts, signal: AbortSignal, deadline: Promise<void>) {
  if (!await alerts.permitted() || signal.aborted || !await db.ready()) return;
  const { interval, removed } = await db.settings();
  if (interval <= 0 || signal.aborted) return;
  const due = selectDuePodcasts(await db.podcasts(), interval).filter((p) => subscribed(p, removed));
  // Rotate by a full worker group before any request can stall. Keep the cursor
  // on the first eligible show's cold row so it survives process death.
  if (due.length > MAX_CONCURRENT_FEEDS) {
    for (const first of due) {
      if (signal.aborted || alerts.isWarm()) return;
      try {
        const previous = await db.read(first.id);
        const start = (previous?.cursor ?? 0) % due.length;
        const cursor = (start + MAX_CONCURRENT_FEEDS) % due.length;
        if (!await db.save(first, previous, { notified: [], ...previous, cursor }, signal)) return;
        due.push(...due.splice(0, start));
        break;
      } catch {
        // One unreadable row must not prevent the other shows from rotating.
      }
    }
  }
  let next = 0;
  const worker = async () => {
    while (next < due.length && !signal.aborted && !alerts.isWarm()) {
      // A slow or broken show stays due. Never write library backoff or fail the batch.
      await checkFeed(due[next++], alerts, signal, deadline).catch(() => {});
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_FEEDS, due.length) }, worker));
}

export function runColdRefresh(alerts: Alerts): Promise<void> {
  if (running) return running;
  const controller = new AbortController();
  // A synchronous parse can occupy the JS thread past the timer. Check the
  // wall clock as well before starting more requests or publishing an alert.
  const endsAt = Date.now() + TASK_BUDGET_MS;
  const bounded = { ...alerts, isWarm: () => alerts.isWarm() || Date.now() >= endsAt };
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve();
    }, TASK_BUDGET_MS);
  });
  running = Promise.race([sweep(bounded, controller.signal, deadline), deadline])
    .catch(() => {}) // e.g. storage unavailable before first unlock
    .finally(() => {
      clearTimeout(timer);
      running = undefined;
    });
  return running;
}

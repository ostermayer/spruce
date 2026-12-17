import * as Network from 'expo-network';
import type { Podcast } from '../../models/types';
import { fetchAndParseFeed } from '../parser/feedParser';
import { ColdRefreshDatabase as db } from '../storage/database';
import { SecureSecrets } from '../storage/secureSecrets';
import { stableId } from '../utils/formatters';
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

export async function alreadyNotified(podcastId: string): Promise<Set<string>> {
  await pendingAlerts.get(podcastId);
  return new Set((await db.read(podcastId))?.notified);
}

// Once the UI has refreshed, use its newer validators. Never forward the old
// subscription's conditional headers to a moved feed or a different login.
function snapshot(p: Podcast): string {
  return stableId('feed', JSON.stringify([
    p.feedUrl, p.subscribedAt, p.settings.username, p.settings.hasPassword,
    p.lastRefreshedAt, p.etag, p.lastModified,
  ]));
}

function alertsEnabled(p: Podcast): boolean {
  // ADR-040: the first store of an offline restore is a back catalogue.
  return p.settings.notificationsEnabled === true && !p.awaitingFirstEpisodes;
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
  const [live] = selectDuePodcasts(await db.podcasts(id), settings.interval);
  const base = snapshot(show);
  if (!live || !alertsEnabled(live) || snapshot(live) !== base || !active()) return;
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
    // Recheck after the GET. The UI may have stored the episodes, switched
    // alerts off, or removed the subscription while the feed was loading.
    const known = new Set((await db.episodes(id)).map((e) => e.guid));
    const notified = new Set(previous?.notified);
    // Both parsers already hash (podcastId, GUID) into episode.id. Bound the
    // window BEFORE filtering so large validator-less feeds do not cycle.
    const candidates = parsed.episodes
      .filter((e) => !known.has(e.guid))
      .slice(0, MAX_NOTIFIED_PER_SHOW);
    const unseen = candidates.filter((e) => !notified.has(e.id));
    if (!active() || !await alerts.permitted()) return;
    const { interval } = await db.settings();
    const [latest] = selectDuePodcasts(await db.podcasts(id), interval);
    if (!latest || !alertsEnabled(latest) || snapshot(latest) !== base || !active()) return;
    if (unseen.length) {
      await alerts.schedule(latest.title, unseen.map((e) => e.title));
    }
    if (signal.aborted) return;
    // Keep the current feed first, then older alerts that have rolled out of it.
    const ids = new Set([...candidates.map((e) => e.id), ...notified]);
    const state = {
      snapshot: base,
      etag: result.etag && result.etag.length <= MAX_VALIDATOR_LENGTH ? result.etag : undefined,
      lastModified: result.lastModified && result.lastModified.length <= MAX_VALIDATOR_LENGTH
        ? result.lastModified : undefined,
      notified: [...ids].slice(0, MAX_NOTIFIED_PER_SHOW),
    };
    if (JSON.stringify(previous) !== JSON.stringify(state)) await db.save(id, state, signal);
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
  if (!await alerts.permitted() || signal.aborted) return;
  const { interval } = await db.settings();
  if (interval <= 0 || signal.aborted) return;
  const due = selectDuePodcasts(await db.podcasts(), interval).filter(alertsEnabled);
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

/**
 * Adaptive Battery-Friendly Per-Podcast Refresh Scheduler.
 * Solves Downcast's classic iOS background refresh problem:
 *  - Every podcast tracks its own `lastRefreshedAt`, `nextRefreshAt`, `consecutiveErrors`,
 *    and inferred release cadence so one freshly updated show NEVER suppresses stale shows.
 *  - Active / daily shows refresh promptly when due; dormant shows (>90 days without a new
 *    episode) automatically relax to 24h checks to conserve battery and cellular radio wakeups.
 *  - Failing feeds use exponential backoff (5m -> 15m -> 1h -> 4h -> 12h) instead of hammering
 *    dead servers in background; manual pull-to-refresh always resets and refreshes all shows.
 */

import { syncsAsSubscription } from '../library/hiddenShows';
import { Episode, Podcast } from '../../models/types';
import { priorityRank } from '../library/podcastPriority';

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export const MIN_REFRESH_INTERVAL_MS = 15 * MINUTE_MS;
export const DORMANT_AGE_MS = 90 * DAY_MS;
export const DORMANT_INTERVAL_MS = 24 * HOUR_MS;

const ERROR_BACKOFF_STEPS_MS = [
  5 * MINUTE_MS,
  15 * MINUTE_MS,
  60 * MINUTE_MS,
  4 * HOUR_MS,
  12 * HOUR_MS,
];

/**
 * Estimates median inter-episode publication cadence from the most recent episodes.
 * Returns undefined if fewer than 2 dated episodes exist.
 */
export function estimatePodcastCadenceMs(episodes: Episode[]): number | undefined {
  const dated = episodes
    .map((e) => e.pubDate)
    .filter((d) => Number.isFinite(d) && d > 0)
    .sort((a, b) => b - a)
    .slice(0, 6);

  if (dated.length < 2) return undefined;

  const gaps: number[] = [];
  for (let i = 0; i < dated.length - 1; i++) {
    const gap = dated[i] - dated[i + 1];
    if (gap > 0) gaps.push(gap);
  }
  if (gaps.length === 0) return undefined;

  gaps.sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)];
}

/**
 * Computes the next refresh timestamp for a podcast after a successful refresh.
 */
export function computeNextRefreshAtSuccess(params: {
  podcastEpisodes: Episode[];
  baseIntervalMinutes: number;
  adaptiveEnabled: boolean;
  nowMs?: number;
}): { nextRefreshAt: number; estimatedCadenceMs?: number } {
  const now = params.nowMs ?? Date.now();
  const baseMs = Math.max(
    MIN_REFRESH_INTERVAL_MS,
    (params.baseIntervalMinutes || 60) * MINUTE_MS
  );
  const cadenceMs = estimatePodcastCadenceMs(params.podcastEpisodes);

  if (!params.adaptiveEnabled) {
    return { nextRefreshAt: now + baseMs, estimatedCadenceMs: cadenceMs };
  }

  const latestPubDate = params.podcastEpisodes.reduce(
    (max, ep) => Math.max(max, ep.pubDate || 0),
    0
  );

  // Dormant / completed shows (no release in > 90 days) back off to daily check
  if (latestPubDate > 0 && now - latestPubDate > DORMANT_AGE_MS) {
    return {
      nextRefreshAt: now + Math.max(baseMs, DORMANT_INTERVAL_MS),
      estimatedCadenceMs: cadenceMs,
    };
  }

  // Daily / news feeds (cadence <= 36h) stay crisp at base interval (capped at 30m only when base <= 2h)
  if (cadenceMs !== undefined && cadenceMs <= 36 * HOUR_MS) {
    const brisk =
      baseMs <= 2 * HOUR_MS
        ? Math.max(MIN_REFRESH_INTERVAL_MS, Math.min(baseMs, 30 * MINUTE_MS))
        : baseMs;
    return { nextRefreshAt: now + brisk, estimatedCadenceMs: cadenceMs };
  }

  // Weekly/bi-weekly shows: if an episode is predicted to drop within the next 6h
  // (or is overdue relative to cadence), refresh at baseInterval; otherwise relax slightly (2x, max 4h)
  if (cadenceMs !== undefined && latestPubDate > 0) {
    const expectedNext = latestPubDate + cadenceMs;
    const msUntilExpected = expectedNext - now;
    if (msUntilExpected <= 6 * HOUR_MS) {
      return { nextRefreshAt: now + baseMs, estimatedCadenceMs: cadenceMs };
    }
    const relaxed = Math.max(baseMs, Math.min(4 * HOUR_MS, baseMs * 2));
    return { nextRefreshAt: now + relaxed, estimatedCadenceMs: cadenceMs };
  }

  return { nextRefreshAt: now + baseMs, estimatedCadenceMs: cadenceMs };
}

/**
 * Computes exponential backoff timestamp after a failed feed refresh.
 */
export function computeNextRefreshAtError(
  previousConsecutiveErrors: number,
  nowMs = Date.now()
): { nextRefreshAt: number; consecutiveErrors: number } {
  const consecutiveErrors = Math.max(1, previousConsecutiveErrors + 1);
  const idx = Math.min(ERROR_BACKOFF_STEPS_MS.length - 1, consecutiveErrors - 1);
  return {
    nextRefreshAt: nowMs + ERROR_BACKOFF_STEPS_MS[idx],
    consecutiveErrors,
  };
}

/**
 * Returns podcasts whose per-show refresh schedule is due right now, ordered by
 * priority (higher priority & most overdue first) so background time budgets always
 * update the most important shows first!
 */
export function selectDuePodcasts(
  podcasts: Podcast[],
  baseIntervalMinutes: number,
  nowMs = Date.now()
): Podcast[] {
  if (baseIntervalMinutes <= 0) return [];
  const baseMs = Math.max(MIN_REFRESH_INTERVAL_MS, baseIntervalMinutes * MINUTE_MS);

  return podcasts
    .filter((p) => {
      if (!syncsAsSubscription(p)) return false;
      const dueAt = p.nextRefreshAt ?? (p.lastRefreshedAt || 0) + baseMs;
      return dueAt <= nowMs;
    })
    .sort((a, b) => {
      const pDiff = priorityRank(a) - priorityRank(b);
      if (pDiff !== 0) return pDiff;
      return (a.lastRefreshedAt || 0) - (b.lastRefreshedAt || 0);
    });
}

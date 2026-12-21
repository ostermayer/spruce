/**
 * Native OS-Scheduled Background Feed Refresh & Local New-Episode Notifications.
 * Uses Expo SDK 58 `expo-background-task` (Apple BGTaskScheduler on iOS, WorkManager on Android),
 * `expo-task-manager`, and `expo-notifications`.
 */

import type { Episode, Podcast } from '../../models/types';
import { Platform } from 'react-native';
import * as BackgroundTask from 'expo-background-task';
import * as TaskManager from 'expo-task-manager';
import * as Notifications from 'expo-notifications';
import { isBadgePermissionGranted } from '../utils/confirmationCopy';

export const PINE_BACKGROUND_REFRESH_TASK = 'PINE_BACKGROUND_FEED_REFRESH';

// Configure foreground notification banner presentation
try {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowAlert: true,
      shouldPlaySound: false,
      shouldSetBadge: false,
      shouldShowBanner: true,
      shouldShowList: true,
    }),
  });
} catch {
  // Non-native test runtime
}

export async function getNotificationPermissionGranted(): Promise<boolean> {
  try {
    const existing = await Notifications.getPermissionsAsync();
    return Boolean(existing.granted);
  } catch {
    return false;
  }
}

export async function requestNotificationPermissionIfNeeded(): Promise<boolean> {
  try {
    const existing = await Notifications.getPermissionsAsync();
    if (existing.granted) return true;
    const req = await Notifications.requestPermissionsAsync();
    return req.granted;
  } catch {
    return false;
  }
}

export async function requestBadgePermissionIfNeeded(): Promise<boolean> {
  try {
    const existing = await Notifications.getPermissionsAsync();
    if (isBadgePermissionGranted(existing, Platform.OS)) return true;
    if (existing.granted) return false;
    const req = await Notifications.requestPermissionsAsync();
    return isBadgePermissionGranted(req, Platform.OS);
  } catch {
    return false;
  }
}

async function scheduleNewEpisodes(title: string, titles: string[]): Promise<void> {
  const body = titles.length === 1
    ? titles[0]
    : `${titles.length} new episodes, including "${titles[0]}"`;
  await Notifications.scheduleNotificationAsync({ content: { title, body }, trigger: null });
}

function androidAlerts(): typeof import('./coldRefresh') {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('./coldRefresh');
}

export async function notifyNewEpisodes(
  show: Podcast,
  episodes: readonly Episode[],
  fallbackGuids: ReadonlySet<string>,
  isCurrent: () => boolean
): Promise<void> {
  if (!episodes.length) return;
  let fresh = episodes;
  if (Platform.OS === 'android') {
    try {
      // The store owns membership and mute state. SQLite only tells us which
      // alerts a cold worker already reserved.
      const notified = await androidAlerts().alreadyNotified(show, episodes, fallbackGuids);
      fresh = episodes.filter((ep) => !notified.has(ep.id));
      if (!fresh.length) return;
    } catch {
      // If the reservation cannot be read, another delivery is unsafe.
      return;
    }
  }
  if (await getNotificationPermissionGranted() && isCurrent()) {
    await scheduleNewEpisodes(show.title, fresh.map((e) => e.title)).catch(() => {});
  }
}

let badgeRequestSeq = 0;
let badgeWriteChain: Promise<void> = Promise.resolve();

/**
 * Updates the OS app icon badge, serialized and guarded by request sequence so an older request
 * awaiting permission never overwrites a newer count (including a clear to 0), and a clear to 0
 * is never blocked waiting on an earlier permission check.
 */
export async function setAppBadgeCount(count: number, isCurrent?: () => boolean): Promise<void> {
  const seq = ++badgeRequestSeq;
  const stillCurrent = () => seq === badgeRequestSeq && (!isCurrent || isCurrent());
  try {
    const next = Math.max(0, Math.round(count));
    if (next > 0) {
      const perms = await Notifications.getPermissionsAsync();
      if (!stillCurrent() || !isBadgePermissionGranted(perms, Platform.OS)) return;
    }
    if (!stillCurrent()) return;
    const write = async () => {
      if (!stillCurrent()) return;
      try {
        await Notifications.setBadgeCountAsync(next);
      } catch {
        // Ignore in unsupported/test runtimes
      }
    };
    badgeWriteChain = badgeWriteChain.then(write, write);
    await badgeWriteChain;
  } catch {
    // Ignore in unsupported/test runtimes
  }
}

let registeredExecutor: (() => Promise<void>) | null = null;

export function setBackgroundRefreshExecutor(executor: () => Promise<void>): void {
  registeredExecutor = executor;
}

// Must be defined at global module scope per expo-task-manager contract.
// Only a cold Android worker runs without the normal store.
try {
  if (!TaskManager.isTaskDefined(PINE_BACKGROUND_REFRESH_TASK)) {
    TaskManager.defineTask(PINE_BACKGROUND_REFRESH_TASK, async () => {
      try {
        if (registeredExecutor) {
          await registeredExecutor();
        } else if (Platform.OS === 'android') {
          await androidAlerts().runColdRefresh({
            permitted: getNotificationPermissionGranted,
            schedule: scheduleNewEpisodes,
            isWarm: () => registeredExecutor !== null,
          });
        } else {
          // Cold headless wake: lazily bootstrap Zustand store without requiring UI mount
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const { usePineStore } = require('../../store/usePineStore') as {
            usePineStore: {
              getState: () => {
                initialize: (options?: { headless?: boolean }) => Promise<void>;
                refreshDuePodcasts: (options?: { headless?: boolean }) => Promise<unknown>;
                drainQueuedDownloads: () => Promise<void>;
                flushAppIconBadge: () => Promise<void>;
              };
            };
          };
          const store = usePineStore.getState();
          await store.initialize({ headless: true });
          await store.refreshDuePodcasts({ headless: true });
          await store.drainQueuedDownloads();
          await store.flushAppIconBadge();
        }
        return BackgroundTask.BackgroundTaskResult.Success;
      } catch {
        return BackgroundTask.BackgroundTaskResult.Failed;
      }
    });
  }
} catch {
  // Safe no-op in non-native test runtimes
}

export async function syncBackgroundRefreshRegistration(
  intervalMinutes: number
): Promise<void> {
  try {
    // Always honor unregister BEFORE checking availability (handles Restricted -> Manual Only!)
    if (intervalMinutes <= 0) {
      await BackgroundTask.unregisterTaskAsync(PINE_BACKGROUND_REFRESH_TASK).catch(
        () => {}
      );
      return;
    }
    const status = await BackgroundTask.getStatusAsync();
    if (status !== BackgroundTask.BackgroundTaskStatus.Available) {
      return;
    }
    await BackgroundTask.registerTaskAsync(PINE_BACKGROUND_REFRESH_TASK, {
      minimumInterval: Math.max(15, intervalMinutes),
    });
  } catch {
    // Expected on iOS Simulator or Expo Go without background task entitlements
  }
}

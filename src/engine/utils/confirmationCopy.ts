/**
 * Counts and wording for confirmations shown before an action changes or removes user data.
 * Screens pass the result to `confirmAction` (DowncastUI) so every confirm reads the same way.
 */

import { Episode } from '../../models/types';
import { LiveUnmark, needsPlayedStateChange } from '../library/libraryEdits';
import { formatTimeMs } from './formatters';

export interface ConfirmationCopy {
  title: string;
  message: string;
  confirmLabel: string;
  destructive: boolean;
}

export interface NoticeCopy {
  title: string;
  message: string;
}

interface DownloadCandidate {
  id: string;
  podcastId: string;
  isStarred: boolean;
  downloadStatus: string;
  localFileUri?: string;
}

export interface ShowDownloadDeletionPlan {
  deletableCount: number;
  starredKeptCount: number;
  keepsCurrentEpisode: boolean;
}

const BOOKMARK_PREVIEW_MAX_CHARS = 80;

function countLabel(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/**
 * Episodes the store would change: the same rule as the bulk edit, so a started episode
 * counts for Mark Unplayed (its position resets) and so does an older backlog one.
 */
export function countEpisodesToMark<T extends Pick<Episode, 'isPlayed' | 'positionMs'>>(
  episodes: readonly T[],
  played: boolean,
  isBacklog: (episode: T) => boolean = () => false,
  live?: LiveUnmark
): number {
  return episodes.filter((ep) => needsPlayedStateChange(ep, played, isBacklog(ep), live)).length;
}

/**
 * `placesKept`: episodes a Mark Unplayed gives back a place a Mark Played took this session
 * (`keepsMarkedPlace`); the message names them only when there are some (review round 1, F10).
 */
export function markEpisodesConfirmation(count: number, played: boolean, placesKept = 0): ConfirmationCopy {
  const episodes = countLabel(count, 'episode');
  return played
    ? {
        title: `Mark ${episodes} played?`,
        message:
          'Resume positions reset, and downloads may be removed by your auto-delete settings.',
        confirmLabel: 'Mark Played',
        destructive: true,
      }
    : {
        title: `Mark ${episodes} unplayed?`,
        message: `${unmarkedStartOver(placesKept)} The one you're listening to keeps its place unless it's nearly finished.`,
        confirmLabel: 'Mark Unplayed',
        destructive: false,
      };
}

function unmarkedStartOver(placesKept: number): string {
  if (placesKept <= 0) return 'Episodes start over.';
  const getsBack = placesKept === 1 ? 'gets its place' : 'get their place';
  return `Episodes start over, but ${placesKept} you marked played ${getsBack} back.`;
}

export function alreadyMarkedNotice(played: boolean): NoticeCopy {
  return {
    title: 'Nothing to change',
    message: played
      ? 'These episodes are already played.'
      : 'These episodes are already unplayed.',
  };
}

export function deleteBookmarkConfirmation(bookmark: {
  note: string;
  positionMs: number;
}): ConfirmationCopy {
  const note = bookmark.note.trim();
  const preview =
    note.length > BOOKMARK_PREVIEW_MAX_CHARS
      ? `${note.slice(0, BOOKMARK_PREVIEW_MAX_CHARS - 1)}…`
      : note;
  const where = `at ${formatTimeMs(bookmark.positionMs)}`;
  return {
    title: 'Delete bookmark?',
    message: `${preview ? `“${preview}” ${where}` : `The bookmark ${where}`} is deleted on all your synced devices.`,
    confirmLabel: 'Delete',
    destructive: true,
  };
}

export function deleteImportedMediaConfirmation(fileCount: number): ConfirmationCopy {
  return {
    title: 'Delete All Imported Media',
    message: `This deletes ${countLabel(fileCount, 'imported file')} from this device. You can't recover them or download them again.`,
    confirmLabel: 'Delete All',
    destructive: true,
  };
}

export function unsubscribePodcastConfirmation(podcastTitle: string): ConfirmationCopy {
  return {
    title: 'Unsubscribe',
    message: `Remove “${podcastTitle}” and delete its downloaded episodes?`,
    confirmLabel: 'Unsubscribe',
    destructive: true,
  };
}

/**
 * Mirrors `deleteDownloadsForPodcast`: starred episodes and the episode playing now keep their
 * files, so the confirm must count only the files that will really be deleted.
 */
export function planShowDownloadDeletion(
  episodes: readonly DownloadCandidate[],
  podcastId: string,
  currentEpisodeId: string | null
): ShowDownloadDeletionPlan {
  const plan: ShowDownloadDeletionPlan = {
    deletableCount: 0,
    starredKeptCount: 0,
    keepsCurrentEpisode: false,
  };
  for (const ep of episodes) {
    const hasFile = ep.downloadStatus === 'downloaded' || Boolean(ep.localFileUri);
    if (ep.podcastId !== podcastId || !hasFile) continue;
    if (ep.id === currentEpisodeId) plan.keepsCurrentEpisode = true;
    else if (ep.isStarred) plan.starredKeptCount += 1;
    else plan.deletableCount += 1;
  }
  return plan;
}

function describeKeptDownloads(plan: ShowDownloadDeletionPlan): string {
  const kept: string[] = [];
  if (plan.starredKeptCount > 0) {
    kept.push(`${countLabel(plan.starredKeptCount, 'starred episode')} kept.`);
  }
  if (plan.keepsCurrentEpisode) kept.push('The episode playing now is kept.');
  return kept.join(' ');
}

export function nothingToDeleteNotice(plan: ShowDownloadDeletionPlan): NoticeCopy {
  return {
    title: 'Nothing to delete',
    message: describeKeptDownloads(plan) || 'This show has no downloaded episodes.',
  };
}

export function deleteShowDownloadsConfirmation(
  plan: ShowDownloadDeletionPlan,
  podcastTitle: string
): ConfirmationCopy {
  const kept = describeKeptDownloads(plan);
  return {
    title: 'Delete Downloads',
    message: `Delete ${countLabel(plan.deletableCount, 'downloaded episode')} for “${podcastTitle}”? ${
      kept ? `${kept} ` : ''
    }Your subscription and play progress stay.`,
    confirmLabel: 'Delete Downloads',
    destructive: true,
  };
}

export function enableAllArchiveConfirmation(showCount: number): ConfirmationCopy {
  return {
    title: `Turn on archiving for ${countLabel(showCount, 'podcast')}?`,
    message:
      'Episodes you download from these podcasts are archived. Archive storage is billed monthly from your credits.',
    confirmLabel: 'Turn On All',
    destructive: false,
  };
}

/** First manual "Capture notes": says what it costs; later captures start without asking. */
export function notesCaptureCostConfirmation(estimatedCost: string): ConfirmationCopy {
  return {
    title: 'Get notes for this episode?',
    message: `About ${estimatedCost}, paid from your credits. Later captures start without asking.`,
    confirmLabel: 'Get Notes',
    destructive: false,
  };
}

export interface NotificationPermissionLike {
  granted?: boolean;
  ios?: { allowsBadge?: boolean | null } | null;
}

/** On iOS, Badges can be turned off even while Allow Notifications is on. */
export function isBadgePermissionGranted(
  perms: NotificationPermissionLike | null | undefined,
  platform: string
): boolean {
  if (!perms?.granted) return false;
  if (platform === 'ios' && perms.ios?.allowsBadge === false) return false;
  return true;
}

/** Step-by-step guidance matching the screen opened by `Linking.openSettings()`. */
export function notificationsSettingsGuidance(
  platform: string,
  purpose: 'alerts' | 'badge'
): ConfirmationCopy {
  const openStep =
    platform === 'ios'
      ? 'Spruce opens in Settings. Tap Notifications and turn on Allow Notifications'
      : 'Spruce opens in App Info. Tap Notifications and turn on notifications';
  let message: string;
  if (purpose === 'alerts') {
    message = `${openStep}. Then turn on New Episode Alerts inside any podcast's Settings.`;
  } else if (platform === 'ios') {
    message = `${openStep}, then turn on Badges so the unplayed count can appear on the app icon.`;
  } else {
    message = `${openStep} so the badge count can appear on the app icon.`;
  }
  return {
    title: 'Enable Notifications in Settings',
    message,
    confirmLabel: 'Open Settings',
    destructive: false,
  };
}

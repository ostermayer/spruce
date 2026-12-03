/**
 * Pure swipe-left-to-delete gesture math & episode swipe action resolution.
 * Zero React Native / Expo imports so 100% unit-testable in Node.
 */

import { Episode, Podcast } from '../models/types';

export type SwipeGestureOutcome = 'closed' | 'open' | 'full_trigger';

export interface EpisodeSwipeActionConfig {
  enabled: boolean;
  kind?: 'delete' | 'delete_imported' | 'cancel';
  label: string;
  icon: 'trash-outline' | 'close-circle-outline';
  allowFullSwipe: boolean;
  actionWidth: number;
}

/**
 * Clamps horizontal swipe translation strictly to the left (`<= 0`), applying smooth
 * rubber-band resistance past `actionWidth` up to `maxLeft`.
 */
export function clampSwipeTranslation(
  rawDx: number,
  actionWidth: number,
  maxLeft: number
): number {
  if (!Number.isFinite(rawDx) || rawDx >= 0) return 0;
  const safeAction = Math.max(40, actionWidth);
  const safeMax = Math.max(safeAction, maxLeft);
  const abs = -rawDx;
  if (abs <= safeAction) {
    return -abs;
  }
  const extra = abs - safeAction;
  const resisted = safeAction + extra * 0.72;
  return -Math.min(safeMax, resisted);
}

/**
 * Resolves whether releasing a swipe gesture should snap closed, snap open to reveal
 * the red Delete button, or immediately trigger full-swipe deletion.
 */
export function resolveSwipeOutcome(params: {
  currentX: number;
  velocityX: number;
  actionWidth: number;
  fullSwipeThreshold?: number;
  allowFullSwipe: boolean;
}): SwipeGestureOutcome {
  const { currentX, velocityX, actionWidth, allowFullSwipe } = params;
  if (!Number.isFinite(currentX) || currentX >= -4) return 'closed';

  const safeAction = Math.max(40, actionWidth);
  const fullThreshold = params.fullSwipeThreshold ?? Math.max(176, safeAction * 2.05);

  if (
    allowFullSwipe &&
    (currentX <= -fullThreshold ||
      (currentX <= -(safeAction * 1.2) && velocityX <= -1050))
  ) {
    return 'full_trigger';
  }

  // Flicking right while open snaps closed cleanly
  if (velocityX >= 420) {
    return 'closed';
  }

  if (currentX <= -(safeAction * 0.45) || (currentX <= -18 && velocityX <= -420)) {
    return 'open';
  }

  return 'closed';
}

/**
 * Determines the swipe-left action for an episode row:
 *  - `downloading` / `queued` -> red "Cancel" (full swipe allowed)
 *  - `downloaded` (or has localFileUri) -> red "Delete" (full swipe allowed for regular episodes
 *    not currently playing; imported local media & active episode snap open safely first)
 *  - Otherwise -> swipe disabled (zero gesture overhead)
 */
export function getEpisodeSwipeActionConfig(
  episode: Pick<Episode, 'downloadStatus' | 'localFileUri'>,
  podcast: Pick<Podcast, 'isImportedMedia'> | undefined,
  isCurrentEpisode: boolean,
  disabled = false
): EpisodeSwipeActionConfig {
  if (disabled) {
    return {
      enabled: false,
      label: '',
      icon: 'trash-outline',
      allowFullSwipe: false,
      actionWidth: 88,
    };
  }

  if (episode.downloadStatus === 'downloading' || episode.downloadStatus === 'queued') {
    return {
      enabled: true,
      kind: 'cancel',
      label: 'Cancel',
      icon: 'close-circle-outline',
      allowFullSwipe: true,
      actionWidth: 88,
    };
  }

  if (episode.downloadStatus === 'downloaded' || Boolean(episode.localFileUri)) {
    if (podcast?.isImportedMedia) {
      return {
        enabled: true,
        kind: 'delete_imported',
        label: 'Delete',
        icon: 'trash-outline',
        allowFullSwipe: false,
        actionWidth: 88,
      };
    }
    return {
      enabled: true,
      kind: 'delete',
      label: 'Delete',
      icon: 'trash-outline',
      allowFullSwipe: !isCurrentEpisode,
      actionWidth: 88,
    };
  }

  return {
    enabled: false,
    label: '',
    icon: 'trash-outline',
    allowFullSwipe: false,
    actionWidth: 88,
  };
}

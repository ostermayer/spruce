/**
 * Pure swipe-left-to-delete gesture math & episode swipe action resolution.
 * Zero React Native / Expo imports so 100% unit-testable in Node.
 */

import { Episode, Podcast } from '../models/types';

export type SwipeGestureOutcome = 'closed' | 'open' | 'full_trigger';

export type EpisodeSwipeMode =
  | 'episode'
  | 'download_only'
  | 'manual_playlist'
  | 'starred';

export interface EpisodeSwipeActionConfig {
  enabled: boolean;
  kind?:
    | 'delete'
    | 'delete_episode'
    | 'delete_imported'
    | 'cancel'
    | 'remove_from_playlist'
    | 'unstar';
  label: string;
  icon: 'trash-outline' | 'close-circle-outline' | 'star-outline';
  allowFullSwipe: boolean;
  actionWidth: number;
}

/** Drag past the action button moves the row this fraction of the finger's travel. */
export const SWIPE_RUBBER_BAND_SLOPE = 0.72;
const MIN_ACTION_WIDTH = 40;
const FULL_SWIPE_MIN_DISTANCE = 176;
const FULL_SWIPE_ACTION_MULTIPLE = 2.05;
const FULL_SWIPE_OVERSHOOT = 44;
const MAX_DRAG_ACTION_MULTIPLE = 2.5;
const OPEN_ONLY_OVERSHOOT = 28;

export interface SwipeDragLimits {
  actionWidth: number;
  fullSwipeThreshold: number;
  /** Furthest the row moves left; a full swipe slides it this far, off the row's edge. */
  maxLeftDrag: number;
  /** Finger travel that maps to `maxLeftDrag` through the rubber band. */
  maxRawDrag: number;
}

/**
 * Computes the next stored `rowWidth` state after an `onLayout` event.
 * Keeps `prevRowWidth` unchanged (eliminating post-mount second renders and native interpolation
 * rebuilds on full-width phone rows) whenever `measuredWidth` matches the effective width
 * (`prevRowWidth || windowWidth`) within subpixel rounding (`< 0.5`). Resets to `0` when the
 * row matches `windowWidth` again so subsequent window resizes continue tracking `windowWidth`.
 */
export function nextMeasuredRowWidth(
  prevRowWidth: number,
  measuredWidth: number,
  windowWidth: number
): number {
  if (!Number.isFinite(measuredWidth) || measuredWidth <= 0) return prevRowWidth;
  const effectivePrev = prevRowWidth > 0 ? prevRowWidth : windowWidth;
  if (Math.abs(effectivePrev - measuredWidth) < 0.5) {
    return prevRowWidth;
  }
  return Math.abs(measuredWidth - windowWidth) < 0.5 ? 0 : measuredWidth;
}

/**
 * Swipe distances for a row of the given width. The width is the row's own measured width,
 * which changes when the window resizes, so callers recompute on every layout. Only the drag
 * range follows the width: the full-swipe threshold is a fixed distance, as it always was, so
 * phones and iPads behave as before.
 */
export function swipeDragLimits(
  rowWidth: number,
  actionWidth: number,
  allowFullSwipe: boolean
): SwipeDragLimits {
  const safeAction = Math.max(MIN_ACTION_WIDTH, actionWidth);
  const width = Number.isFinite(rowWidth) && rowWidth > 0 ? rowWidth : 0;
  const fullSwipeThreshold = Math.max(
    FULL_SWIPE_MIN_DISTANCE,
    safeAction * FULL_SWIPE_ACTION_MULTIPLE
  );
  const maxLeftDrag = allowFullSwipe
    ? Math.max(
        width,
        fullSwipeThreshold + FULL_SWIPE_OVERSHOOT,
        safeAction * MAX_DRAG_ACTION_MULTIPLE
      )
    : safeAction + OPEN_ONLY_OVERSHOOT;
  const maxRawDrag = safeAction + (maxLeftDrag - safeAction) / SWIPE_RUBBER_BAND_SLOPE;
  return { actionWidth: safeAction, fullSwipeThreshold, maxLeftDrag, maxRawDrag };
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
  const safeAction = Math.max(MIN_ACTION_WIDTH, actionWidth);
  const safeMax = Math.max(safeAction, maxLeft);
  const abs = -rawDx;
  if (abs <= safeAction) {
    return -abs;
  }
  const extra = abs - safeAction;
  const resisted = safeAction + extra * SWIPE_RUBBER_BAND_SLOPE;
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
 *  - `manual_playlist` -> red "Remove" (removes from that manual playlist)
 *  - `download_only` (Downloads tab, Offline Storage, Downloaded playlist) -> red "Delete"
 *    deletes the local download (or imported file with confirmation); disabled if not downloaded.
 *  - `starred` (Starred playlist) -> red "Delete" if downloaded, else red "Unstar" if starred.
 *  - `episode` (default: Unplayed / Smart playlists & Podcast detail) ->
 *      - imported local media -> red "Delete" (confirms permanent deletion)
 *      - unplayed / in-progress (streamed OR downloaded!) -> red "Delete" (deletes any local
 *        download AND marks played so it disappears immediately from Unplayed, matching Downcast).
 *        Starred and started episodes need the tap on Delete: a full swipe cannot remove them.
 *      - played & downloaded -> red "Delete" (frees local download file)
 *      - played & not downloaded -> disabled
 */
export function getEpisodeSwipeActionConfig(
  episode: Pick<Episode, 'downloadStatus' | 'localFileUri'> &
    Partial<Pick<Episode, 'isPlayed' | 'isStarred' | 'positionMs'>>,
  podcast: Pick<Podcast, 'isImportedMedia'> | undefined,
  isCurrentEpisode: boolean,
  disabled = false,
  mode: EpisodeSwipeMode = 'episode'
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

  if (mode === 'manual_playlist') {
    return {
      enabled: true,
      kind: 'remove_from_playlist',
      label: 'Remove',
      icon: 'trash-outline',
      allowFullSwipe: true,
      actionWidth: 88,
    };
  }

  const hasLocalDownload =
    episode.downloadStatus === 'downloaded' || Boolean(episode.localFileUri);

  if (hasLocalDownload && podcast?.isImportedMedia) {
    return {
      enabled: true,
      kind: 'delete_imported',
      label: 'Delete',
      icon: 'trash-outline',
      allowFullSwipe: false,
      actionWidth: 88,
    };
  }

  if (mode === 'download_only') {
    if (hasLocalDownload) {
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

  if (mode === 'starred') {
    if (hasLocalDownload) {
      return {
        enabled: true,
        kind: 'delete',
        label: 'Delete',
        icon: 'trash-outline',
        allowFullSwipe: !isCurrentEpisode,
        actionWidth: 88,
      };
    }
    if (episode.isStarred) {
      return {
        enabled: true,
        kind: 'unstar',
        label: 'Unstar',
        icon: 'star-outline',
        allowFullSwipe: true,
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

  // Default `episode` mode (Unplayed / Smart Playlists / Podcast Detail):
  // Any unplayed/in-progress episode (streamed OR downloaded) can be swiped left to Delete
  // (removes any local file + marks played so it clears cleanly from Unplayed!).
  if (episode.isPlayed === false) {
    // A stray full swipe must never throw away a starred or half-heard episode.
    const isProtected = Boolean(episode.isStarred) || (episode.positionMs ?? 0) > 0;
    return {
      enabled: true,
      kind: 'delete_episode',
      label: 'Delete',
      icon: 'trash-outline',
      allowFullSwipe: !isCurrentEpisode && !isProtected,
      actionWidth: 88,
    };
  }

  if (hasLocalDownload) {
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

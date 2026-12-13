/**
 * Playlist sort labels, shared by the playlist screen's sort sheet, the playlist editor
 * and Settings → Unplayed Order, so one order reads the same everywhere.
 *
 * ZERO React Native / Expo imports so it compiles and tests under `node --test`.
 */

import type { PlaylistSortOrder } from '../../models/types';

/** Listed in the order the sort sheets show them. */
export const PLAYLIST_SORT_LABELS: Record<PlaylistSortOrder, string> = {
  newest_first: 'Newest First',
  oldest_first: 'Oldest First',
  priority_then_newest: 'Priority, then Newest',
  priority_then_oldest: 'Priority, then Oldest',
  shortest_first: 'Shortest First',
  longest_first: 'Longest First',
  podcast_title: 'Podcast Title (A–Z)',
  manual: 'Manual Order',
};

export const PLAYLIST_SORT_OPTIONS: readonly { value: PlaylistSortOrder; label: string }[] = (
  Object.keys(PLAYLIST_SORT_LABELS) as PlaylistSortOrder[]
).map((value) => ({ value, label: PLAYLIST_SORT_LABELS[value] }));

/**
 * True for a sort order this version knows. A stored value comes from the database or a
 * synced peer, so it is checked as an own key: `'__proto__'` or `'toString'` is not an order.
 */
function isKnownSortOrder(value: string): value is PlaylistSortOrder {
  return Object.prototype.hasOwnProperty.call(PLAYLIST_SORT_LABELS, value);
}

/** The sort-sheet label of a stored order. An unknown value reads as Newest First. */
export function playlistSortLabel(sortOrder: string): string {
  return isKnownSortOrder(sortOrder)
    ? PLAYLIST_SORT_LABELS[sortOrder]
    : PLAYLIST_SORT_LABELS.newest_first;
}

export type UnplayedOrder = 'newest' | 'oldest' | 'alphabetical' | 'priority';

/** Settings → Unplayed Order. Each choice is stored as the Unplayed playlist's `sortOrder`. */
export const UNPLAYED_ORDER_OPTIONS: readonly {
  order: UnplayedOrder;
  label: string;
  sortOrder: PlaylistSortOrder;
}[] = [
  { order: 'newest', label: 'Newest', sortOrder: 'newest_first' },
  { order: 'oldest', label: 'Oldest', sortOrder: 'oldest_first' },
  // By show name A–Z, newest first within a show.
  { order: 'alphabetical', label: 'Alphabetical', sortOrder: 'podcast_title' },
  // Top shows first, newest first within a level.
  { order: 'priority', label: 'Priority', sortOrder: 'priority_then_newest' },
];

export function unplayedSortOrderFor(order: UnplayedOrder): PlaylistSortOrder {
  const option = UNPLAYED_ORDER_OPTIONS.find((o) => o.order === order);
  return option?.sortOrder ?? UNPLAYED_ORDER_OPTIONS[0].sortOrder;
}

/**
 * The Settings row value. An order picked on the playlist screen that Settings does not
 * offer (Shortest First, say) still shows by its sort-sheet name. An unknown stored value (a
 * bad synced one, say) shows as Newest, so the row is never blank.
 */
export function unplayedOrderLabel(sortOrder: string): string {
  const option = UNPLAYED_ORDER_OPTIONS.find((o) => o.sortOrder === sortOrder);
  if (option) return option.label;
  const newest = UNPLAYED_ORDER_OPTIONS[0].label;
  return isKnownSortOrder(sortOrder) ? PLAYLIST_SORT_LABELS[sortOrder] : newest;
}

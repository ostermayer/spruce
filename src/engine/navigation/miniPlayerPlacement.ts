/**
 * Where a root-stack route shows the now-playing bar. The bar of a pushed detail screen lives
 * inside that screen, so it moves with the screen on push, pop and interactive swipe-back.
 * Zero React Native imports so it can be unit-tested in Node.
 */

/**
 * - `wrapper`: the root Stack's `screenLayout` puts the bar under the screen, on the bottom edge.
 * - `screen`: the screen renders the bar itself, directly above its own bottom toolbar.
 * - `none`: no detail bar (the tabs keep theirs above the tab bar; modals cover the screen).
 */
export type DetailMiniPlayerPlacement = 'wrapper' | 'screen' | 'none';

/** Root routes with no detail bar: the launch route, the tabs, and modals. */
const ROUTES_WITHOUT_DETAIL_BAR: ReadonlySet<string> = new Set([
  'index',
  '(tabs)',
  'player',
  'playlist/editor',
  'note/[id]/edit',
]);

/** Pushed routes with their own bottom toolbar; the bar sits directly above it. */
const ROUTES_WITH_BOTTOM_TOOLBAR: ReadonlySet<string> = new Set([
  'playlist/[id]',
  'podcast/[id]',
]);

/** Every other root route, known or new, is a pushed detail screen and gets the wrapper. */
export function detailMiniPlayerPlacement(routeName: string): DetailMiniPlayerPlacement {
  if (ROUTES_WITHOUT_DETAIL_BAR.has(routeName)) return 'none';
  if (ROUTES_WITH_BOTTOM_TOOLBAR.has(routeName)) return 'screen';
  return 'wrapper';
}

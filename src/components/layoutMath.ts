/**
 * Layout rules that follow the window, never the device. Spruce's window changes size while it
 * runs (iPhone Duo folding and unfolding, iPad windows, iPhone Mirroring), so nothing here reads
 * the screen: callers pass the insets and sizes they measured.
 * Zero React Native imports so it can be unit-tested in Node.
 */

/** Text-heavy screens stop growing at this width; wider windows center the column. */
export const READABLE_CONTENT_MAX_WIDTH = 700;

/**
 * Centers a column of at most READABLE_CONTENT_MAX_WIDTH in its container and fills narrower
 * containers. It sizes against the container, not the window, so it is also right inside a page
 * sheet. Every iPhone held upright is narrower than the cap, so phones look the same.
 */
export const READABLE_COLUMN = {
  width: '100%',
  maxWidth: READABLE_CONTENT_MAX_WIDTH,
  alignSelf: 'center',
} as const;

export interface HorizontalInsets {
  left: number;
  right: number;
}

export interface HorizontalPadding {
  paddingLeft: number;
  paddingRight: number;
}

/**
 * Side padding that keeps content clear of the side safe-area insets (iPhone Duo's camera and
 * vertical status bar on the outer display), on top of the container's own padding. Both insets
 * are 0 on current iPhones and iPads held upright, so there it is just the base padding.
 */
export function horizontalSafePadding(
  insets: HorizontalInsets,
  basePadding = 0
): HorizontalPadding {
  return {
    paddingLeft: basePadding + Math.max(0, insets.left),
    paddingRight: basePadding + Math.max(0, insets.right),
  };
}

const SETTINGS_FOOTER_GAP = 48;

/** The detail mini player covers the bottom inset itself when visible. */
export function settingsBottomPadding(bottomInset: number, miniPlayerShown: boolean): number {
  return SETTINGS_FOOTER_GAP + (miniPlayerShown ? 0 : Math.max(0, bottomInset));
}

// Space between the status bar and a full-screen modal's own top bar.
const BELOW_STATUS_BAR_GAP = 4;
// With the status bar in a vertical bar (iPhone Duo) the top inset is 0, while UIKit still keeps
// navigation bars this far below the top edge. Expo Router's headers use the same value.
const VERTICAL_BAR_TOP_GAP = 24;
// Older fallbacks for a missing top inset, kept so no current device changes.
const IOS_MISSING_INSET_TOP = 54;
const ANDROID_MISSING_INSET_TOP = 10;

/**
 * Top padding for a full-screen modal that draws its own top bar (the player). Follows the
 * reported inset; when the status bar has moved into a vertical bar there is nothing above the
 * content, so it lines up with where UIKit puts navigation bars instead of guessing a notch.
 */
export function fullScreenTopPadding(
  insetTop: number,
  hasVerticalBar: boolean,
  isIOS: boolean
): number {
  if (insetTop > 0) return insetTop + BELOW_STATUS_BAR_GAP;
  if (hasVerticalBar) return VERTICAL_BAR_TOP_GAP;
  return isIOS ? IOS_MISSING_INSET_TOP : ANDROID_MISSING_INSET_TOP;
}

/** Room kept above a bottom sheet or dialog, so it never reaches under the status bar. */
export const BOTTOM_SHEET_TOP_MARGIN = 16;

/**
 * A bottom sheet's tallest size: the window below the top inset and margin. Its body scrolls
 * inside it (large text), and its dismiss buttons stay on screen below the body.
 */
export function bottomSheetMaxHeight(windowHeight: number, insetTop: number): number {
  return Math.max(0, windowHeight - Math.max(0, insetTop) - BOTTOM_SHEET_TOP_MARGIN);
}

/** A list item's indent and marker together take at most this share of the width. */
export const LIST_GUTTER_MAX_FRACTION = 0.4;

/**
 * A nested list item's left margin: depth x indent, cut back so the indent and the marker
 * column stay within `LIST_GUTTER_MAX_FRACTION` of the width (0 until it is measured). Deep
 * lists at large text keep most of the width for their text.
 */
export function listItemIndent(
  depth: number,
  indent: number,
  markerWidth: number,
  contentWidth: number
): number {
  const wanted = Math.max(0, depth) * indent;
  if (!(contentWidth > 0)) return wanted;
  return Math.max(0, Math.min(wanted, contentWidth * LIST_GUTTER_MAX_FRACTION - markerWidth));
}

/**
 * Whether a label and the controls beside it need two lines: when the label's longest text
 * (in ems, at its font size and text scale, the phone's size included) and the controls do
 * not fit the row, the controls move under the label, so no word of the label breaks.
 */
export function labelAndControlsStack(input: {
  rowWidth: number;
  labelEm: number;
  labelFontSize: number;
  textScale: number;
  controlsWidth: number;
  gap: number;
}): boolean {
  if (!(input.rowWidth > 0)) return false;
  const label = input.labelEm * input.labelFontSize * input.textScale;
  return label + input.gap + input.controlsWidth > input.rowWidth;
}

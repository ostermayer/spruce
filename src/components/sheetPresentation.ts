/**
 * One native sheet transition at a time, for iOS pageSheet modals.
 *
 * React Native's iOS Modal loses events when a sheet changes direction mid-animation: a sheet
 * reopened while it dismisses never reports its next dismissal, and a sheet closed before it
 * finished presenting can end up in that state too. So a change waits until the sheet reports
 * that it arrived (Modal `onShow` or `onDismiss`), and only the latest wanted value is sent.
 */

export interface SheetPresentationState {
  /** The value last sent to the native sheet. */
  sent: boolean;
  /** True from a send until the sheet reports that it arrived there. */
  settling: boolean;
}

export const SHEET_AT_REST: SheetPresentationState = { sent: false, settling: false };

/** Sends `wanted` if the sheet is at rest; otherwise keeps the running transition. */
export function nextSheetPresentation(
  state: SheetPresentationState,
  wanted: boolean
): SheetPresentationState {
  if (state.settling || state.sent === wanted) return state;
  return { sent: wanted, settling: true };
}

/** The sheet finished presenting (`shown` true) or dismissing; other reports change nothing. */
export function sheetArrived(state: SheetPresentationState, shown: boolean): SheetPresentationState {
  if (!state.settling || state.sent !== shown) return state;
  return { sent: shown, settling: false };
}

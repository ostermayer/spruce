/**
 * A Switch's colors from the app theme, the same on every switch. iOS paints the off track
 * from the device's appearance and ignores `trackColor.false`, so a light app theme on a dark
 * device showed a white thumb on a near-white track; `ios_backgroundColor` puts the theme's
 * color under that track. Android paints `trackColor.false` itself.
 * Zero React Native imports so the colors stay unit-testable in Node.
 */

import { PineTheme } from './themeModel';

/** The thumb while off: white on every theme, as the system's. */
export const SWITCH_OFF_THUMB = '#FFFFFF';

export function switchColors(theme: PineTheme, on: boolean) {
  return {
    trackColor: { false: theme.colors.border, true: theme.colors.accent },
    ios_backgroundColor: theme.colors.border,
    thumbColor: on ? theme.colors.accentText : SWITCH_OFF_THUMB,
  };
}

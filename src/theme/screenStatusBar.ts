/**
 * The status bar a native-stack screen asks for, from the app theme. On iOS each screen's view
 * controller decides it (`UIViewControllerBasedStatusBarAppearance`), and a screen that sets
 * none follows the device's appearance: white text on a light app theme on a dark device.
 * Android sets none here: a `statusBarStyle` on any Screen latches react-native-screens's
 * process-wide `didSetStatusBarAppearance` flag and turns every Screen without one "light";
 * the root layout's expo-status-bar drives it there instead.
 * Zero React Native imports so the rule stays unit-testable in Node.
 */

export type ScreenStatusBarStyle = 'light' | 'dark';

export function screenStatusBarOptions(
  os: string,
  isDark: boolean
): { statusBarStyle?: ScreenStatusBarStyle } {
  return os === 'ios' ? { statusBarStyle: isDark ? 'light' : 'dark' } : {};
}

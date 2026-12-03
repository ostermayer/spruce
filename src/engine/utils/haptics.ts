import * as Haptics from 'expo-haptics';

let hapticsEnabledGetter: () => boolean = () => true;

/**
 * Registers the live settings reader so every haptic helper across Spruce respects
 * Settings -> Miscellaneous -> Haptic Feedback without circular store imports.
 */
export function registerHapticsEnabledGetter(getter: () => boolean): void {
  hapticsEnabledGetter = getter;
}

export function isHapticsEnabled(): boolean {
  try {
    return Boolean(hapticsEnabledGetter());
  } catch {
    return true;
  }
}

export function hapticSelection(): void {
  if (!isHapticsEnabled()) return;
  Haptics.selectionAsync().catch(() => {});
}

export function hapticImpact(
  style: Haptics.ImpactFeedbackStyle = Haptics.ImpactFeedbackStyle.Light
): void {
  if (!isHapticsEnabled()) return;
  Haptics.impactAsync(style).catch(() => {});
}

export function hapticNotification(
  type: Haptics.NotificationFeedbackType = Haptics.NotificationFeedbackType.Success
): void {
  if (!isHapticsEnabled()) return;
  Haptics.notificationAsync(type).catch(() => {});
}

import { useEffect, useSyncExternalStore } from 'react';
import { Platform } from 'react-native';
import * as Haptics from 'expo-haptics';
import { requireOptionalNativeModule } from 'expo-modules-core';
import { useFocusEffect } from 'expo-router';
import type { IconColor, IconPicture } from '../engine/appIcons/catalog';
import {
  canApply,
  createSingleFlightIconSwitcher,
} from '../engine/appIcons/pickerModel';
import { usePineStore } from '../store/usePineStore';
import { hapticNotification, hapticSelection } from '../engine/utils/haptics';

interface ExpoAlternateAppIconsNative {
  readonly supportsAlternateIcons?: boolean;
  getAppIconName?: () => string | null;
  setAlternateAppIcon?: (name: string | null) => Promise<string | null>;
}

function getNativeAppIconsModule(): ExpoAlternateAppIconsNative | null {
  try {
    return requireOptionalNativeModule<ExpoAlternateAppIconsNative>('ExpoAlternateAppIcons');
  } catch {
    return null;
  }
}

// The OS may finish after the initiating screen unmounts. Both screens
// observe the same lock and share its pending choice and completion.
const switcher = createSingleFlightIconSwitcher({
  onApplied: () => {
    if (Platform.OS === 'android') usePineStore.getState().refreshAppIconBadge();
  },
  getAppIconName: () => getNativeAppIconsModule()?.getAppIconName?.(),
  setAlternateAppIcon: async (name) => {
    const mod = getNativeAppIconsModule();
    if (!mod?.setAlternateAppIcon) throw new Error('Alternate app icons are unavailable.');
    return mod.setAlternateAppIcon(name);
  },
});

export function isAlternateAppIconSupported(): boolean {
  const mod = getNativeAppIconsModule();
  return Boolean(
    mod &&
      mod.supportsAlternateIcons === true &&
      typeof mod.getAppIconName === 'function' &&
      typeof mod.setAlternateAppIcon === 'function'
  );
}

// The operation belongs to the OS and can outlive any one picker.
function useIconState() {
  const state = useSyncExternalStore(switcher.subscribe, switcher.getSnapshot, switcher.getSnapshot);
  useFocusEffect(switcher.refresh);
  return state;
}

export function useCurrentAppIcon() {
  const state = useIconState();
  return { supported: isAlternateAppIconSupported(), current: state.current, refresh: switcher.refresh };
}

function pickPicture(picture: IconPicture) {
  const before = switcher.getSnapshot().selected.picture;
  switcher.pickPicture(picture);
  if (switcher.getSnapshot().selected.picture !== before) hapticSelection();
}

function pickColor(color: IconColor) {
  const before = switcher.getSnapshot().selected.color;
  switcher.pickColor(color);
  if (switcher.getSnapshot().selected.color !== before) hapticSelection();
}

async function apply() {
  const state = switcher.getSnapshot();
  if (!isAlternateAppIconSupported() || !canApply(state)) return;
  const result = await switcher.apply(state.selected);
  if (result.status === 'ignored') return;
  hapticNotification(result.status === 'ok'
    ? Haptics.NotificationFeedbackType.Success : Haptics.NotificationFeedbackType.Error);
}

export function useAppIconPicker() {
  const supported = isAlternateAppIconSupported();
  const state = useIconState();
  useEffect(() => switcher.endBrowse, []);
  return { supported, state, canApplySelection: supported && canApply(state), pickPicture, pickColor, apply };
}

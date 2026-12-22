import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import * as Haptics from 'expo-haptics';
import { requireOptionalNativeModule } from 'expo-modules-core';
import { useFocusEffect } from 'expo-router';
import {
  DEFAULT_ICON_CHOICE,
  iconChoiceFromNative,
  iconChoicesEqual,
  type IconChoice,
  type IconColor,
  type IconPicture,
} from '../engine/appIcons/catalog';
import {
  applyFinished,
  applyStarted,
  canApply,
  createSingleFlightIconSwitcher,
  initialPickerState,
  selectColor,
  selectPicture,
  syncCurrentIcon,
  type AppIconPickerState,
} from '../engine/appIcons/pickerModel';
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
// observe the same lock and read the current icon again when it clears.
const switcher = createSingleFlightIconSwitcher({
  getAppIconName: () => getNativeAppIconsModule()?.getAppIconName?.(),
  setAlternateAppIcon: async (name) => {
    const mod = getNativeAppIconsModule();
    if (!mod?.setAlternateAppIcon) throw new Error('Alternate app icons are unavailable.');
    return mod.setAlternateAppIcon(name);
  },
});

function useIconRefresh(refresh: () => void) {
  const applying = useSyncExternalStore(switcher.subscribe, switcher.isApplying, () => false);
  useFocusEffect(useCallback(() => {
    if (!applying) refresh();
  }, [applying, refresh]));
  return applying;
}

export function isAlternateAppIconSupported(): boolean {
  const mod = getNativeAppIconsModule();
  return Boolean(
    mod &&
      mod.supportsAlternateIcons === true &&
      typeof mod.getAppIconName === 'function' &&
      typeof mod.setAlternateAppIcon === 'function'
  );
}

/**
 * Reads the currently active OS app icon. Never stores a copy in SQLite, settings,
 * backups, or Device Sync — the operating system is the single source of truth.
 */
export function readCurrentAppIconChoice(): IconChoice {
  const mod = getNativeAppIconsModule();
  if (!mod || typeof mod.getAppIconName !== 'function') {
    return { ...DEFAULT_ICON_CHOICE };
  }
  try {
    return iconChoiceFromNative(mod.getAppIconName());
  } catch {
    return { ...DEFAULT_ICON_CHOICE };
  }
}

/**
 * Lightweight hook for Appearance settings: reports whether alternate icons are supported
 * and tracks the icon currently in use, refreshing whenever the screen regains focus.
 */
export function useCurrentAppIcon(): {
  supported: boolean;
  current: IconChoice;
  refresh: () => void;
} {
  const supported = isAlternateAppIconSupported();
  const [current, setCurrent] = useState<IconChoice>(() =>
    supported ? readCurrentAppIconChoice() : { ...DEFAULT_ICON_CHOICE }
  );

  const refresh = useCallback(() => {
    if (!supported) return;
    const next = readCurrentAppIconChoice();
    setCurrent((prev) => (iconChoicesEqual(prev, next) ? prev : next));
  }, [supported]);

  useIconRefresh(refresh);

  return { supported, current, refresh };
}

/**
 * State and actions for the App Icon picker screen.
 * Browsing never changes the icon; only `apply()` calls the native API, guarded by a
 * synchronous single-flight lock so quick double-taps trigger one native call.
 */
export function useAppIconPicker(): {
  supported: boolean;
  state: AppIconPickerState;
  canApplySelection: boolean;
  pickPicture: (picture: IconPicture) => void;
  pickColor: (color: IconColor) => void;
  apply: () => Promise<void>;
} {
  const supported = isAlternateAppIconSupported();
  const [state, setState] = useState<AppIconPickerState>(() =>
    initialPickerState(supported ? readCurrentAppIconChoice() : DEFAULT_ICON_CHOICE)
  );
  const stateRef = useRef(state);
  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const applying = useIconRefresh(useCallback(() => {
    if (!supported) return;
    const synced = syncCurrentIcon(stateRef.current, readCurrentAppIconChoice());
    if (synced !== stateRef.current) {
      stateRef.current = synced;
      setState(synced);
    }
  }, [supported]));

  const pickPicture = useCallback((picture: IconPicture) => {
    const prev = stateRef.current;
    const next = selectPicture(prev, picture);
    if (next === prev) return;
    if (prev.selected.picture !== picture) {
      hapticSelection();
    }
    stateRef.current = next;
    setState(next);
  }, []);

  const pickColor = useCallback((color: IconColor) => {
    const prev = stateRef.current;
    const next = selectColor(prev, color);
    if (next === prev) return;
    if (prev.selected.color !== color) {
      hapticSelection();
    }
    stateRef.current = next;
    setState(next);
  }, []);

  const apply = useCallback(async () => {
    if (!supported || switcher.isApplying()) return;
    const snapshot = stateRef.current;
    if (!canApply(snapshot)) return;

    const started = applyStarted(snapshot);
    stateRef.current = started;
    setState(started);

    const outcome = await switcher.apply(snapshot.selected);
    if (!mountedRef.current || outcome.status === 'ignored') return;

    const ok = outcome.status === 'ok';
    hapticNotification(
      ok ? Haptics.NotificationFeedbackType.Success : Haptics.NotificationFeedbackType.Error
    );
    const finished = applyFinished(stateRef.current, ok);
    stateRef.current = finished;
    setState(finished);
  }, [supported]);

  return {
    supported,
    state: applying ? { ...state, applying: true } : state,
    canApplySelection: supported && !applying && canApply(state),
    pickPicture,
    pickColor,
    apply,
  };
}

import { useCallback, useEffect, useRef, useState } from 'react';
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
  type SingleFlightIconSwitcher,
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

  useFocusEffect(
    useCallback(() => {
      refresh();
    }, [refresh])
  );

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
  const [switcher] = useState<SingleFlightIconSwitcher>(() =>
    createSingleFlightIconSwitcher({
      getAppIconName: () => {
        const mod = getNativeAppIconsModule();
        if (!mod || typeof mod.getAppIconName !== 'function') return null;
        return mod.getAppIconName();
      },
      setAlternateAppIcon: async (name) => {
        const mod = getNativeAppIconsModule();
        if (!mod || typeof mod.setAlternateAppIcon !== 'function') {
          throw new Error('Alternate app icons are unavailable.');
        }
        return mod.setAlternateAppIcon(name);
      },
    })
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

  useFocusEffect(
    useCallback(() => {
      if (!supported) return;
      const live = readCurrentAppIconChoice();
      const synced = syncCurrentIcon(stateRef.current, live);
      if (synced !== stateRef.current) {
        stateRef.current = synced;
        setState(synced);
      }
    }, [supported])
  );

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
  }, [supported, switcher]);

  return {
    supported,
    state,
    canApplySelection: supported && canApply(state),
    pickPicture,
    pickColor,
    apply,
  };
}

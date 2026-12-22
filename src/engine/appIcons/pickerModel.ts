/**
 * Pure state machine and single-flight native switch coordinator for the App Icon picker.
 * Zero React Native / Expo imports so Node unit tests exercise every state transition and
 * concurrency / failure path directly.
 */

import {
  iconChoicesEqual,
  nativeIconName,
  type IconChoice,
  type IconColor,
  type IconPicture,
} from './catalog';

export const APP_ICON_SWITCH_ERROR = "Couldn't change the icon. Try again.";

export interface AppIconPickerState {
  readonly current: Readonly<IconChoice>;
  readonly selected: Readonly<IconChoice>;
  readonly applying: boolean;
  readonly error: string | null;
}

export function initialPickerState(current: IconChoice): AppIconPickerState {
  const copy: IconChoice = { picture: current.picture, color: current.color };
  return {
    current: copy,
    selected: { ...copy },
    applying: false,
    error: null,
  };
}

export function selectPicture(
  state: AppIconPickerState,
  picture: IconPicture
): AppIconPickerState {
  if (state.applying) return state;
  if (state.selected.picture === picture && state.error === null) return state;
  return {
    ...state,
    selected: { picture, color: state.selected.color },
    error: null,
  };
}

export function selectColor(state: AppIconPickerState, color: IconColor): AppIconPickerState {
  if (state.applying) return state;
  if (state.selected.color === color && state.error === null) return state;
  return {
    ...state,
    selected: { picture: state.selected.picture, color },
    error: null,
  };
}

export function canApply(state: AppIconPickerState): boolean {
  return !state.applying && !iconChoicesEqual(state.selected, state.current);
}

export function applyStarted(state: AppIconPickerState): AppIconPickerState {
  if (!canApply(state)) return state;
  return {
    ...state,
    applying: true,
    error: null,
  };
}

export function applyFinished(state: AppIconPickerState, ok: boolean): AppIconPickerState {
  if (ok) {
    const applied: IconChoice = {
      picture: state.selected.picture,
      color: state.selected.color,
    };
    return {
      current: applied,
      selected: { ...applied },
      applying: false,
      error: null,
    };
  }
  return {
    current: state.current,
    selected: state.selected,
    applying: false,
    error: APP_ICON_SWITCH_ERROR,
  };
}

/**
 * Updates `current` when the screen re-reads the OS icon (e.g. on focus).
 * Never interrupts an in-flight switch, and preserves an unsaved browse selection.
 */
export function syncCurrentIcon(
  state: AppIconPickerState,
  nextCurrent: IconChoice
): AppIconPickerState {
  if (state.applying) return state;
  if (iconChoicesEqual(state.current, nextCurrent)) return state;
  const copy: IconChoice = { picture: nextCurrent.picture, color: nextCurrent.color };
  const wasMatchingCurrent = iconChoicesEqual(state.selected, state.current);
  return {
    ...state,
    current: copy,
    selected: wasMatchingCurrent ? { ...copy } : state.selected,
  };
}

export interface NativeAppIconAdapter {
  getAppIconName: () => string | null | undefined;
  setAlternateAppIcon: (name: string | null) => Promise<string | null>;
}

export type AppIconSwitchOutcome =
  | { readonly status: 'ok' }
  | { readonly status: 'failed' }
  | { readonly status: 'ignored' };

export interface SingleFlightIconSwitcher {
  isApplying: () => boolean;
  subscribe: (listener: () => void) => () => void;
  apply: (choice: IconChoice) => Promise<AppIconSwitchOutcome>;
}

/** The native read must confirm the target, including the default alias. */
export function createSingleFlightIconSwitcher(
  adapter: NativeAppIconAdapter
): SingleFlightIconSwitcher {
  let inFlight = false;
  const listeners = new Set<() => void>();
  function setApplying(value: boolean) {
    inFlight = value;
    for (const listener of listeners) listener();
  }

  return {
    isApplying: () => inFlight,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    apply: async (choice: IconChoice): Promise<AppIconSwitchOutcome> => {
      if (inFlight) return { status: 'ignored' };
      setApplying(true);
      const targetNative = nativeIconName(choice);
      try {
        await adapter.setAlternateAppIcon(targetNative);
        const observed = adapter.getAppIconName();
        const active = observed === 'Default' ? null : observed;
        return active === targetNative ? { status: 'ok' } : { status: 'failed' };
      } catch {
        return { status: 'failed' };
      } finally {
        setApplying(false);
      }
    },
  };
}

/**
 * Pure state machine and single-flight native switch coordinator for the App Icon picker.
 * Zero React Native / Expo imports so Node unit tests exercise every state transition and
 * concurrency / failure path directly.
 */

import {
  DEFAULT_ICON_CHOICE,
  iconChoiceFromNative,
  iconChoicesEqual,
  nativeIconName,
  type IconChoice,
  type IconColor,
  type IconPicture,
} from './catalog';

export const APP_ICON_SWITCH_ERROR = "Couldn't change the icon. Try again.";

export interface AppIconPickerState {
  readonly uncertain?: boolean;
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
  return !state.applying && (state.uncertain === true || !iconChoicesEqual(state.selected, state.current));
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
    ...state,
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
  if (!state.uncertain && iconChoicesEqual(state.current, nextCurrent) && !state.error) return state;
  const copy: IconChoice = { picture: nextCurrent.picture, color: nextCurrent.color };
  const wasMatchingCurrent = iconChoicesEqual(state.selected, state.current);
  return {
    ...state,
    current: copy,
    selected: wasMatchingCurrent && !state.error ? { ...copy } : state.selected,
    uncertain: false,
    error: iconChoicesEqual(state.selected, copy) ? null : state.error,
  };
}

export interface NativeAppIconAdapter {
  onApplied?: () => void;
  getAppIconName: () => string | null | undefined;
  setAlternateAppIcon: (name: string | null) => Promise<string | null>;
}

export type AppIconSwitchOutcome =
  | { readonly status: 'ok' }
  | { readonly status: 'failed' }
  | { readonly status: 'ignored' };

export interface SingleFlightIconSwitcher {
  getSnapshot: () => AppIconPickerState;
  refresh: () => void;
  endBrowse: () => void;
  pickPicture: (picture: IconPicture) => void;
  pickColor: (color: IconColor) => void;
  isApplying: () => boolean;
  subscribe: (listener: () => void) => () => void;
  apply: (choice: IconChoice) => Promise<AppIconSwitchOutcome>;
}

/** The native read must confirm the target, including the default alias. */
export function createSingleFlightIconSwitcher(
  adapter: NativeAppIconAdapter
): SingleFlightIconSwitcher {
  let state = initialPickerState(DEFAULT_ICON_CHOICE);
  const listeners = new Set<() => void>();
  function readCurrent(): IconChoice | undefined {
    try {
      const name = adapter.getAppIconName();
      const choice = iconChoiceFromNative(name);
      // Unknown aliases also map to Classic for display. They cannot
      // confirm that the default alias is actually the only active one.
      if (nativeIconName(choice) === (name === 'Default' ? null : name)) return choice;
    } catch {
      // A partial switch can leave more than one active alias.
    }
    return undefined;
  }

  function publish(next: AppIconPickerState) {
    if (next === state) return;
    state = next;
    for (const listener of listeners) listener();
  }

  return {
    getSnapshot: () => state,
    isApplying: () => state.applying,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    refresh() {
      if (state.applying) return;
      const current = readCurrent();
      publish(current ? syncCurrentIcon(state, current) : { ...state, uncertain: true });
    },
    endBrowse() {
      if (!state.applying) publish({ ...state, selected: state.current, error: null });
    },
    pickPicture: picture => publish(selectPicture(state, picture)),
    pickColor: color => publish(selectColor(state, color)),
    async apply(choice) {
      if (state.applying) return { status: 'ignored' };
      publish({ ...state, selected: choice, applying: true, error: null });
      const target = nativeIconName(choice);
      let accepted = false;
      try {
        await adapter.setAlternateAppIcon(target);
        accepted = true;
      } catch {
        // A rejection can follow a partial change. Check the OS either way.
      }
      const observed = readCurrent();
      const ok = accepted && observed !== undefined && iconChoicesEqual(observed, choice);
      const next = applyFinished(state, ok);
      publish(ok ? next : { ...next, current: observed ?? state.current, uncertain: !observed });
      if (ok) adapter.onApplied?.();
      return ok ? { status: 'ok' } : { status: 'failed' };
    },
  };
}

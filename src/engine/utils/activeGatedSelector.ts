/**
 * Pure Zustand selector gating helpers so blurred tabs and covered stack screens keep their
 * last rendered snapshot while off-screen and snap synchronously to live state on refocus.
 *
 * ZERO React / React Native imports so this compiles and tests directly under `node --test`.
 */

/**
 * Wraps a fixed Zustand selector so it freezes on its last computed value while `active === false`,
 * preventing off-screen re-renders without unmounting the component.
 */
export function createActiveGatedSelector<S, T>(
  selectLive: (state: S) => T
): (state: S, active: boolean) => T {
  let hasValue = false;
  let cached!: T;
  return (state: S, active: boolean): T => {
    if (active || !hasValue) {
      cached = selectLive(state);
      hasValue = true;
    }
    return cached;
  };
}

/**
 * Creates a focus-gated selector wrapper usable with inline/dynamic selectors.
 * While `isFocused === false` (after the initial read), returns the exact cached reference so
 * Zustand's `Object.is` check skips re-renders completely; when `isFocused` flips `true`,
 * computes and caches `selectLive(state)` synchronously during that render.
 */
export function createFocusGatedSelector<S, T>(): (
  state: S,
  isFocused: boolean,
  selectLive: (state: S) => T
) => T {
  let hasValue = false;
  let cached!: T;
  return (state: S, isFocused: boolean, selectLive: (state: S) => T): T => {
    if (isFocused || !hasValue) {
      cached = selectLive(state);
      hasValue = true;
    }
    return cached;
  };
}

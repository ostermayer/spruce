import { useState } from 'react';
import { usePineStore } from '../store/usePineStore';
import { usePineNotesStore } from '../engine/notes/notesService';
import { createFocusGatedSelector } from '../engine/utils/activeGatedSelector';

type PineStoreState = ReturnType<typeof usePineStore.getState>;
type PineNotesStoreState = ReturnType<typeof usePineNotesStore.getState>;

/**
 * Focus-gated wrapper around `usePineStore`.
 * While `isFocused === false`, returns the last seen reference so Zustand skips re-renders
 * on blurred tabs and covered stack screens; when `isFocused` flips `true`, synchronously
 * reads the latest live state during that render.
 */
export function useFocusGatedStore<T>(
  isFocused: boolean,
  selector: (state: PineStoreState) => T
): T {
  const [gate] = useState(() => createFocusGatedSelector<PineStoreState, T>());
  return usePineStore((s) => gate(s, isFocused, selector));
}

/** Focus-gated wrapper around `usePineNotesStore`. */
export function useFocusGatedNotesStore<T>(
  isFocused: boolean,
  selector: (state: PineNotesStoreState) => T
): T {
  const [gate] = useState(() => createFocusGatedSelector<PineNotesStoreState, T>());
  return usePineNotesStore((s) => gate(s, isFocused, selector));
}

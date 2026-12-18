import React, { createContext, useContext, useMemo } from 'react';
import { useWindowDimensions } from 'react-native';
import { usePineStore } from '../store/usePineStore';
import {
  DEFAULT_TEXT_SIZES,
  normalizeTextSizes,
  textScaleFactor,
  TextSizeKey,
  TextSizes,
} from './textScale';

const TextSizesContext = createContext<TextSizes>(DEFAULT_TEXT_SIZES);
/** The factor for text in the nearest area: a number, so a row reads one cheap context. */
const TextScaleContext = createContext<number>(1);

/**
 * Near the app root: reads the saved Text Size once for the whole tree. Text outside any
 * `TextArea` is menus text.
 */
export function TextSizeProvider({ children }: { children: React.ReactNode }) {
  const saved = usePineStore((s) => s.settings.textSizes);
  const sizes = useMemo(() => normalizeTextSizes(saved), [saved]);
  return (
    <TextSizesContext.Provider value={sizes}>
      <TextScaleContext.Provider value={textScaleFactor(sizes, 'menus')}>
        {children}
      </TextScaleContext.Provider>
    </TextSizesContext.Provider>
  );
}

/** Marks a subtree as one area: its app `Text` and `TextInput` use that area's size. */
export function TextArea({ area, children }: { area: TextSizeKey; children: React.ReactNode }) {
  const factor = useAreaTextScale(area);
  return <TextScaleContext.Provider value={factor}>{children}</TextScaleContext.Provider>;
}

/** The factor for text right here (All x the nearest area). */
export function useTextScale(): number {
  return useContext(TextScaleContext);
}

/** The factor for an area, wherever the caller sits (the WebView editor, header titles). */
export function useAreaTextScale(area: TextSizeKey): number {
  return textScaleFactor(useContext(TextSizesContext), area);
}

/** For code above `TextSizeProvider` (the root layout's header options): reads the store. */
export function useSavedTextScale(key: TextSizeKey): number {
  const saved = usePineStore((s) => s.settings.textSizes);
  return textScaleFactor(normalizeTextSizes(saved), key);
}

/** The saved sizes, snapped to steps (the settings screen). */
export function useTextSizes(): TextSizes {
  return useContext(TextSizesContext);
}

/**
 * The phone's text size x the app's factor here: for layouts that switch at large text
 * (fewer grid columns, more lines) where they used the window's `fontScale` alone.
 */
export function useEffectiveFontScale(): number {
  const { fontScale } = useWindowDimensions();
  return fontScale * useTextScale();
}

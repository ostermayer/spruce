import React, { createContext, useContext, useMemo } from 'react';
import { useWindowDimensions } from 'react-native';
import { usePineStore } from '../store/usePineStore';
import {
  barTextScale,
  barTitleFontSize,
  chromeTextScale,
  DEFAULT_TEXT_SIZES,
  normalizeTextSizes,
  textScaleFactor,
  TextSizeKey,
  TextSizes,
} from './textScale';

const TextSizesContext = createContext<TextSizes>(DEFAULT_TEXT_SIZES);
/** The factor for text in the nearest area: a number, so a row reads one cheap context. */
const TextScaleContext = createContext<number>(1);
/** True inside `TextChrome`: its text follows `chromeTextScale`. */
const TextChromeContext = createContext(false);
/** The phone's text size, read once at the root instead of in every text. */
const PhoneFontScaleContext = createContext(1);

/**
 * Near the app root: reads the saved Text Size once for the whole tree. Text outside any
 * `TextArea` is menus text.
 */
export function TextSizeProvider({ children }: { children: React.ReactNode }) {
  const saved = usePineStore((s) => s.settings.textSizes);
  const sizes = useMemo(() => normalizeTextSizes(saved), [saved]);
  const { fontScale } = useWindowDimensions();
  return (
    <PhoneFontScaleContext.Provider value={fontScale > 0 ? fontScale : 1}>
      <TextSizesContext.Provider value={sizes}>
        <TextScaleContext.Provider value={textScaleFactor(sizes, 'menus')}>
          {children}
        </TextScaleContext.Provider>
      </TextSizesContext.Provider>
    </PhoneFontScaleContext.Provider>
  );
}

/** The phone's text size (Dynamic Type, Android font scale), as React Native applies it. */
export function usePhoneFontScale(): number {
  return useContext(PhoneFontScaleContext);
}

/** Marks a subtree as one area: its app `Text` and `TextInput` use that area's size. */
export function TextArea({ area, children }: { area: TextSizeKey; children: React.ReactNode }) {
  const factor = useAreaTextScale(area);
  return <TextScaleContext.Provider value={factor}>{children}</TextScaleContext.Provider>;
}

/**
 * Marks a subtree as chrome (fixed-size or single-row controls): every app `Text` in it is
 * capped like `<Text chrome>`. Renders no view.
 */
export function TextChrome({ children }: { children: React.ReactNode }) {
  return <TextChromeContext.Provider value>{children}</TextChromeContext.Provider>;
}

/** True inside `TextChrome`. */
export function useIsTextChrome(): boolean {
  return useContext(TextChromeContext);
}

/** The factor for text right here (All x the nearest area). */
export function useTextScale(): number {
  return useContext(TextScaleContext);
}

/** The factor for an area, wherever the caller sits (the WebView editor, header titles). */
export function useAreaTextScale(area: TextSizeKey): number {
  return textScaleFactor(useContext(TextSizesContext), area);
}

/**
 * For code above `TextSizeProvider` (the root layout's header options): reads the store. It
 * selects the number, so a change to another area does not re-render the caller.
 */
export function useSavedTextScale(key: TextSizeKey): number {
  return usePineStore((s) => textScaleFactor(normalizeTextSizes(s.settings.textSizes), key));
}

/**
 * A navigation bar title's size (`barTitleFontSize`), from the saved Menus & Lists size, so
 * it also works above the provider. `rendererScales`: the bar applies the phone's size itself.
 */
export function useHeaderTitleFontSize(baseFontSize: number, rendererScales: boolean): number {
  const menusFactor = useSavedTextScale('menus');
  const { fontScale } = useWindowDimensions();
  return barTitleFontSize(baseFontSize, menusFactor, fontScale, rendererScales);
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
  return usePhoneFontScale() * useTextScale();
}

/**
 * How large chrome text of an area ends up (`chromeTextScale`): for layouts that reserve room
 * for it, such as the rows under the inline video.
 */
export function useChromeTextScale(area: TextSizeKey): number {
  return chromeTextScale(useAreaTextScale(area), usePhoneFontScale());
}

/** How large a navigation title of an area ends up (`barTextScale`, the tighter bar cap). */
export function useBarTextScale(area: TextSizeKey): number {
  return barTextScale(useAreaTextScale(area), usePhoneFontScale());
}

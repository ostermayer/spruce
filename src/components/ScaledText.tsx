import React, { createContext, useContext } from 'react';
import {
  Text as RNText,
  TextInput as RNTextInput,
  StyleSheet,
  type StyleProp,
  type TextStyle,
} from 'react-native';
import { useIsTextChrome, useTextScale } from '../theme/textSizeContext';
import { chromeMaxFontSizeMultiplier, limitTextScale, scaleTextStyle } from '../theme/textScale';

/**
 * The app's `Text` and `TextInput`: React Native's, with the listener's Text Size for the
 * nearest `TextArea` (menus outside any). Same props and refs as React Native's, plus
 * `chrome`. Text with `allowFontScaling={false}` stays fixed, and `maxFontSizeMultiplier`
 * caps the app's size and the phone's together (see `limitTextScale`). Icons render React
 * Native's own `Text`, so they never scale.
 */

interface ChromeProp {
  /**
   * Text in a fixed-size or single-row control: its whole scale stops at
   * `CHROME_TEXT_MAX_SCALE`. Inside a `TextChrome` subtree every text is chrome.
   */
  chrome?: boolean;
}

type TextProps = React.ComponentProps<typeof RNText> & ChromeProp;
type TextInputProps = React.ComponentProps<typeof RNTextInput> & ChromeProp;

/**
 * Inside an app `Text`: the cap it used (0 for none), which a nested text inherits, as React
 * Native's does. Null outside any text; a nested text without a size inherits its parent's.
 */
const ParentTextCapContext = createContext<number | null>(null);

interface ScaledProps {
  style: StyleProp<TextStyle>;
  /** The whole cap this text uses (app x phone), for nested texts; undefined for none. */
  cap: number | undefined;
  maxFontSizeMultiplier: number | undefined;
}

function useScaledProps(
  style: StyleProp<TextStyle>,
  allowFontScaling: boolean | undefined,
  ownCap: number | undefined,
  chrome: boolean | undefined,
  parentCap: number | null
): ScaledProps {
  const scale = useTextScale();
  const chromeHere = useIsTextChrome();
  const given = ownCap ?? (parentCap || undefined);
  const cap = (chrome ?? chromeHere) ? chromeMaxFontSizeMultiplier(given) : given;
  if (scale === 1 || allowFontScaling === false) {
    return { style, cap, maxFontSizeMultiplier: cap };
  }
  const limited = limitTextScale(scale, cap);
  const override = scaleTextStyle(StyleSheet.flatten(style), limited.factor, parentCap !== null);
  return {
    style: override ? [style, override] : style,
    cap,
    maxFontSizeMultiplier: limited.maxFontSizeMultiplier ?? undefined,
  };
}

/** Like React Native's own check: only element children can hold a nested `Text`. */
function hasElementChild(children: React.ReactNode): boolean {
  if (Array.isArray(children)) return children.some((child) => child != null && typeof child === 'object');
  return children != null && typeof children === 'object';
}

export function Text({ chrome, ...props }: TextProps) {
  const parentCap = useContext(ParentTextCapContext);
  const scaled = useScaledProps(
    props.style,
    props.allowFontScaling,
    props.maxFontSizeMultiplier,
    chrome,
    parentCap
  );
  const text = (
    <RNText {...props} style={scaled.style} maxFontSizeMultiplier={scaled.maxFontSizeMultiplier} />
  );
  if (!hasElementChild(props.children)) return text;
  return (
    <ParentTextCapContext.Provider value={scaled.cap ?? 0}>{text}</ParentTextCapContext.Provider>
  );
}

export function TextInput({ chrome, ...props }: TextInputProps) {
  const scaled = useScaledProps(
    props.style,
    props.allowFontScaling,
    props.maxFontSizeMultiplier,
    chrome,
    null
  );
  return (
    <RNTextInput
      {...props}
      style={scaled.style}
      maxFontSizeMultiplier={scaled.maxFontSizeMultiplier}
    />
  );
}

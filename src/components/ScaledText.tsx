import React, { createContext, useContext } from 'react';
import {
  Text as RNText,
  TextInput as RNTextInput,
  StyleSheet,
  type StyleProp,
  type TextStyle,
} from 'react-native';
import { useIsTextChrome, usePhoneFontScale, useTextScale } from '../theme/textSizeContext';
import { chromeAppFactor, limitTextScale, scaleTextStyle } from '../theme/textScale';

/**
 * The app's `Text` and `TextInput`: React Native's, with the listener's Text Size for the
 * nearest `TextArea` (menus outside any). Same props and refs as React Native's, plus
 * `chrome`. Text with `allowFontScaling={false}` stays fixed, and `maxFontSizeMultiplier`
 * caps the app's size and the phone's together (see `limitTextScale`). Icons render React
 * Native's own `Text`, so they never scale.
 */

interface ChromeProp {
  /**
   * Text in a fixed-size or single-row control: Text Size raises it only up to
   * `chromeTextScale`, and never below the phone's own size. Inside a `TextChrome` subtree
   * every text is chrome.
   */
  chrome?: boolean;
}

type TextProps = React.ComponentProps<typeof RNText> & ChromeProp;
type TextInputProps = React.ComponentProps<typeof RNTextInput> & ChromeProp;

/** What a nested text inherits from the app `Text` around it; null outside any text. */
interface ParentText {
  /** The cap it used (0 for none), as React Native's nested texts inherit theirs. */
  cap: number;
  chrome: boolean;
}

const ParentTextContext = createContext<ParentText | null>(null);

interface ScaledProps {
  style: StyleProp<TextStyle>;
  /** The whole cap this text uses (app x phone), for nested texts; undefined for none. */
  cap: number | undefined;
  chrome: boolean;
  maxFontSizeMultiplier: number | undefined;
}

/** The app's factor: content takes it all; chrome only up to the chrome rule. */
function appFactorFor(scale: number, chrome: boolean, phoneScale: number): number {
  return chrome ? chromeAppFactor(scale, phoneScale) : scale;
}

function useScaledProps(
  style: StyleProp<TextStyle>,
  allowFontScaling: boolean | undefined,
  ownCap: number | undefined,
  chromeProp: boolean | undefined,
  parent: ParentText | null
): ScaledProps {
  const scale = useTextScale();
  const chromeHere = useIsTextChrome();
  const phoneScale = usePhoneFontScale();
  const chrome = chromeProp ?? (chromeHere || Boolean(parent?.chrome));
  const given = ownCap ?? (parent?.cap || undefined);
  const capped = typeof given === 'number' && given >= 1;
  // An explicit cap (tab labels, navigation titles) bounds the app's size and the phone's
  // together; otherwise the phone's size is React Native's, untouched.
  const factor = capped ? scale : appFactorFor(scale, chrome, phoneScale);
  if (factor === 1 || allowFontScaling === false) {
    return { style, cap: given, chrome, maxFontSizeMultiplier: given };
  }
  const limited = limitTextScale(factor, given);
  const override = scaleTextStyle(StyleSheet.flatten(style), limited.factor, parent !== null);
  return {
    style: override ? [style, override] : style,
    cap: given,
    chrome,
    maxFontSizeMultiplier: limited.maxFontSizeMultiplier ?? undefined,
  };
}

/** Like React Native's own check: only element children can hold a nested `Text`. */
function hasElementChild(children: React.ReactNode): boolean {
  if (Array.isArray(children)) return children.some((child) => child != null && typeof child === 'object');
  return children != null && typeof children === 'object';
}

export function Text({ chrome, ...props }: TextProps) {
  const parent = useContext(ParentTextContext);
  const scaled = useScaledProps(
    props.style,
    props.allowFontScaling,
    props.maxFontSizeMultiplier,
    chrome,
    parent
  );
  const text = (
    <RNText {...props} style={scaled.style} maxFontSizeMultiplier={scaled.maxFontSizeMultiplier} />
  );
  if (!hasElementChild(props.children)) return text;
  return (
    <ParentTextContext.Provider value={{ cap: scaled.cap ?? 0, chrome: scaled.chrome }}>
      {text}
    </ParentTextContext.Provider>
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

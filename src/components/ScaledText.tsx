import React, { createContext, useContext } from 'react';
import {
  Text as RNText,
  TextInput as RNTextInput,
  StyleSheet,
  type StyleProp,
  type TextStyle,
} from 'react-native';
import { useTextScale } from '../theme/textSizeContext';
import { limitTextScale, scaleTextStyle } from '../theme/textScale';

/**
 * The app's `Text` and `TextInput`: React Native's, with the listener's Text Size for the
 * nearest `TextArea` (menus outside any). Same props and refs as React Native's. Text with
 * `allowFontScaling={false}` stays fixed, and `maxFontSizeMultiplier` caps the app's size and
 * the phone's together (see `limitTextScale`). Icons render React Native's own `Text`, so
 * they never scale.
 */

type TextProps = React.ComponentProps<typeof RNText>;
type TextInputProps = React.ComponentProps<typeof RNTextInput>;

/** True inside an app `Text`: a nested text without a size inherits its parent's. */
const InsideTextContext = createContext(false);

interface ScaledProps {
  style: StyleProp<TextStyle>;
  maxFontSizeMultiplier: number | undefined;
}

function useScaledProps(
  style: StyleProp<TextStyle>,
  allowFontScaling: boolean | undefined,
  maxFontSizeMultiplier: number | undefined,
  insideText: boolean
): ScaledProps {
  const scale = useTextScale();
  if (scale === 1 || allowFontScaling === false) return { style, maxFontSizeMultiplier };
  const limited = limitTextScale(scale, maxFontSizeMultiplier);
  const override = scaleTextStyle(StyleSheet.flatten(style), limited.factor, insideText);
  return {
    style: override ? [style, override] : style,
    maxFontSizeMultiplier: limited.maxFontSizeMultiplier ?? undefined,
  };
}

/** Like React Native's own check: only element children can hold a nested `Text`. */
function hasElementChild(children: React.ReactNode): boolean {
  if (Array.isArray(children)) return children.some((child) => child != null && typeof child === 'object');
  return children != null && typeof children === 'object';
}

export function Text(props: TextProps) {
  const insideText = useContext(InsideTextContext);
  const scaled = useScaledProps(
    props.style,
    props.allowFontScaling,
    props.maxFontSizeMultiplier,
    insideText
  );
  const text = (
    <RNText {...props} style={scaled.style} maxFontSizeMultiplier={scaled.maxFontSizeMultiplier} />
  );
  if (insideText || !hasElementChild(props.children)) return text;
  return <InsideTextContext.Provider value>{text}</InsideTextContext.Provider>;
}

export function TextInput(props: TextInputProps) {
  const scaled = useScaledProps(
    props.style,
    props.allowFontScaling,
    props.maxFontSizeMultiplier,
    false
  );
  return (
    <RNTextInput
      {...props}
      style={scaled.style}
      maxFontSizeMultiplier={scaled.maxFontSizeMultiplier}
    />
  );
}

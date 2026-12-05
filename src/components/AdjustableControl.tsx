import React from 'react';
import { AccessibilityActionEvent, StyleProp, View, ViewStyle } from 'react-native';

const ADJUST_ACTIONS = [{ name: 'increment' }, { name: 'decrement' }] as const;

/**
 * Makes the slider inside it one VoiceOver / TalkBack "adjustable" element with a spoken
 * value. The community Slider does not pass onAccessibilityAction to its iOS view, so a
 * swipe up or down on the slider itself would do nothing; this wrapper owns the element
 * and hides the native slider from screen readers. Touch still goes to the slider.
 */
export function AdjustableControl({
  label,
  valueText,
  disabled = false,
  onIncrement,
  onDecrement,
  style,
  children,
}: {
  label: string;
  valueText: string;
  disabled?: boolean;
  onIncrement: () => void;
  onDecrement: () => void;
  style?: StyleProp<ViewStyle>;
  children: React.ReactNode;
}) {
  const handleAction = (event: AccessibilityActionEvent) => {
    if (disabled) return;
    if (event.nativeEvent.actionName === 'increment') onIncrement();
    if (event.nativeEvent.actionName === 'decrement') onDecrement();
  };

  return (
    <View
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={label}
      accessibilityValue={{ text: valueText }}
      accessibilityState={{ disabled }}
      accessibilityActions={ADJUST_ACTIONS}
      onAccessibilityAction={handleAction}
      style={style}
    >
      {/* Android only: keeps TalkBack from also focusing the native slider. */}
      <View importantForAccessibility="no-hide-descendants">{children}</View>
    </View>
  );
}

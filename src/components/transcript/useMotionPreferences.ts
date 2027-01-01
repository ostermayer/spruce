import { useEffect, useState } from 'react';
import { AccessibilityInfo } from 'react-native';

type Flag = 'screenReader' | 'reduceMotion';

/** `null` until the phone has answered. */
export type MotionPreferences = Record<Flag, boolean | null>;

const UNKNOWN: MotionPreferences = { screenReader: null, reduceMotion: null };

/** Whether a screen reader runs and whether Reduce Motion is on, kept up to date. */
export function useMotionPreferences(): MotionPreferences {
  const [preferences, setPreferences] = useState(UNKNOWN);

  useEffect(() => {
    let mounted = true;
    const take = (flag: Flag) => (on: boolean) => {
      if (mounted) setPreferences((now) => (now[flag] === on ? now : { ...now, [flag]: on }));
    };
    const takeFalse = (flag: Flag) => () => take(flag)(false);
    const subscriptions = [
      AccessibilityInfo.addEventListener('screenReaderChanged', take('screenReader')),
      AccessibilityInfo.addEventListener('reduceMotionChanged', take('reduceMotion')),
    ];
    AccessibilityInfo.isScreenReaderEnabled().then(take('screenReader'), takeFalse('screenReader'));
    AccessibilityInfo.isReduceMotionEnabled().then(take('reduceMotion'), takeFalse('reduceMotion'));
    return () => {
      mounted = false;
      subscriptions.forEach((subscription) => subscription.remove());
    };
  }, []);

  return preferences;
}

import { useColorScheme } from 'react-native';
import { AccentTintId, ThemePreference } from '../models/types';
import { usePineStore } from '../store/usePineStore';
import { PineTheme, resolveTheme } from './themeModel';

export * from './themeModel';

export function usePineTheme(
  preferenceOverride?: ThemePreference,
  accentOverride?: AccentTintId
): PineTheme {
  const systemScheme = useColorScheme();
  const storeTheme = usePineStore((s) => s.settings.theme);
  const storeAccent = usePineStore((s) => s.settings.accentTint);
  return resolveTheme(
    preferenceOverride ?? storeTheme,
    systemScheme,
    accentOverride ?? storeAccent
  );
}

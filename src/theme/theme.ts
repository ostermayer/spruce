import { Platform, useColorScheme } from 'react-native';
import { AccentTintId, ThemePreference } from '../models/types';
import { usePineStore } from '../store/usePineStore';
import { PineTheme, resolveTheme } from './themeModel';

export * from './themeModel';

/**
 * Native system monospace font family reserved strictly for technical tokens
 * (Lightning BOLT11 invoices, invoice/receipt IDs, credit recovery keys, and Pear P2P pairing links).
 * All standard UI text must leave `fontFamily` unset so iOS renders Apple San Francisco (`SF Pro`)
 * via CoreText and Android renders its native system sans.
 */
export const PINE_MONO_FONT: string = Platform.OS === 'ios' ? 'Menlo' : 'monospace';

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

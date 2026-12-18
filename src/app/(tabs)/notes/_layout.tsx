import React from 'react';
import { Platform } from 'react-native';
import { Stack } from 'expo-router';
import { usePineStore } from '../../../store/usePineStore';
import { screenStatusBarOptions } from '../../../theme/screenStatusBar';
import { PINE_TYPOGRAPHY, usePineTheme } from '../../../theme/theme';
import { useHeaderTitleFontSize } from '../../../theme/textSizeContext';

export const unstable_settings = {
  anchor: 'index',
};

/**
 * Nested Stack inside the Notes tab so folder detail and processing screens keep
 * native iOS swipe-back, Android back, and the bottom tab bar + MiniPlayerBar.
 */
export default function NotesTabStackLayout() {
  const settings = usePineStore((s) => s.settings);
  const theme = usePineTheme(settings.theme);
  // Native bars: iOS draws the title at this size, Android scales it by the phone's text size.
  const headerTitleSize = useHeaderTitleFontSize(
    PINE_TYPOGRAPHY.screenHeader.fontSize,
    Platform.OS === 'android'
  );

  return (
    <Stack
      screenOptions={{
        headerStyle: {
          backgroundColor: theme.colors.headerBackground,
        },
        headerTitleStyle: {
          color: theme.colors.text,
          ...PINE_TYPOGRAPHY.screenHeader,
          fontSize: headerTitleSize,
        },
        headerTintColor: theme.colors.accent,
        headerBackButtonDisplayMode: 'minimal',
        contentStyle: {
          backgroundColor: theme.colors.groupedBackground,
        },
        // Its own screens ask too, as the root stack's do (iOS only).
        ...screenStatusBarOptions(Platform.OS, theme.isDark),
      }}
    >
      <Stack.Screen name="index" options={{ title: 'Notes' }} />
      <Stack.Screen name="show/[show]" options={{ title: 'Show Notes' }} />
      <Stack.Screen name="processing" options={{ title: 'Processing' }} />
    </Stack>
  );
}

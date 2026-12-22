import { hasVisibleLibraryContent } from '../engine/library/hiddenShows';
import React, { useEffect } from 'react';
import { View } from 'react-native';
import { router } from 'expo-router';
import { usePineStore } from '../store/usePineStore';
import { usePineTheme } from '../theme/theme';
import {
  isInitialLaunchRouteCompleted,
  resolveInitialLaunchRoutes,
} from '../engine/navigation/launchRoute';

/**
 * Cold-launch landing stub (`/`).
 * Renders a themed placeholder behind the native SplashScreen so `RootLayout` performs
 * the single deterministic Default Open Screen (+ Auto Now Playing) transition with zero
 * flash or double-redirect. Only self-redirects if `/` is revisited *after* cold-launch
 * routing has completed, so it can never race `RootLayout`'s async `Linking.getInitialURL()`.
 */
export default function Index() {
  const initialized = usePineStore((s) => s.initialized);
  const themePref = usePineStore((s) => s.settings.theme);
  const theme = usePineTheme(themePref);

  useEffect(() => {
    if (!initialized || !isInitialLaunchRouteCompleted()) return;
    const timer = setTimeout(() => {
      const s = usePineStore.getState();
      const launch = resolveInitialLaunchRoutes({
        defaultOpenScreen: s.settings.defaultOpenScreen,
        playlists: s.playlists,
        playback: s.playback,
        episodes: s.episodes,
        hasLibraryContent: hasVisibleLibraryContent(s.podcasts, s.episodes),
      });
      router.replace(launch.baseTab);
    }, 350);
    return () => clearTimeout(timer);
  }, [initialized]);

  return <View style={{ flex: 1, backgroundColor: theme.colors.background }} />;
}

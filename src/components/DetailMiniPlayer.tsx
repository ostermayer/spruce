import React from 'react';
import { StyleSheet, View } from 'react-native';
import { useIsFocused } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { usePineStore } from '../store/usePineStore';
import { usePineTheme } from '../theme/theme';
import { detailMiniPlayerPlacement } from '../engine/navigation/miniPlayerPlacement';
import { findEpisodeById } from './DowncastUI';
import { MiniPlayerBar } from './MiniPlayerBar';

/** The bar needs a current episode that is still in the library. */
export function useDetailMiniPlayerShown(): boolean {
  return usePineStore((s) => Boolean(findEpisodeById(s.episodes, s.playback.currentEpisodeId)));
}

/**
 * The now-playing bar of a pushed detail screen. It renders inside the screen, so it moves with
 * the screen on push, pop and swipe-back. On the bottom edge it also fills the bottom safe area;
 * above a screen's own toolbar, the toolbar fills it instead.
 * Pass `active={false}` while the screen is covered, to freeze the bar's tick selectors.
 */
export function DetailMiniPlayer({
  active,
  atBottomEdge,
}: {
  active: boolean;
  atBottomEdge: boolean;
}) {
  const insets = useSafeAreaInsets();
  const theme = usePineTheme();
  const shown = useDetailMiniPlayerShown();
  if (!shown) return null;

  return (
    <View
      style={{
        backgroundColor: theme.colors.surfaceElevated,
        paddingBottom: atBottomEdge ? insets.bottom : 0,
      }}
    >
      <MiniPlayerBar active={active} />
    </View>
  );
}

function DetailScreenWithMiniPlayer({ children }: { children: React.ReactElement }) {
  const isFocused = useIsFocused();
  return (
    <View style={styles.column}>
      <View style={styles.screen}>{children}</View>
      <DetailMiniPlayer active={isFocused} atBottomEdge />
    </View>
  );
}

/**
 * The root Stack's `screenLayout`. Puts the bar under every pushed detail screen that has no
 * bottom toolbar of its own; other routes render unchanged (see `detailMiniPlayerPlacement`).
 * Expo Router drops a `Stack.Screen`'s own `layout` prop, so the choice is made here by name.
 */
export function renderDetailScreenLayout({
  route,
  children,
}: {
  route: { name: string };
  children: React.ReactElement;
}): React.ReactElement {
  if (detailMiniPlayerPlacement(route.name) !== 'wrapper') return children;
  return <DetailScreenWithMiniPlayer>{children}</DetailScreenWithMiniPlayer>;
}

const styles = StyleSheet.create({
  column: { flex: 1 },
  screen: { flex: 1 },
});

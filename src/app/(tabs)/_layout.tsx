import React from 'react';
import { StyleSheet, TouchableOpacity, useWindowDimensions, View } from 'react-native';
import { Text } from '../../components/ScaledText';
import { Tabs, useSegments } from 'expo-router';
import type { BottomTabHeaderProps } from 'expo-router/js-tabs';
import { Header, getHeaderTitle } from 'expo-router/react-navigation';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { usePineStore } from '../../store/usePineStore';
import { Episode } from '../../models/types';
import { PINE_TYPOGRAPHY, usePineTheme } from '../../theme/theme';
import { chromeAppFactor, tabLabelMaxScale } from '../../theme/textScale';
import {
  useHeaderTitleFontSize,
  usePhoneFontScale,
  useTextScale,
} from '../../theme/textSizeContext';
import { MiniPlayerBar } from '../../components/MiniPlayerBar';
import { horizontalSafePadding } from '../../components/layoutMath';

const TAB_META: Record<
  string,
  {
    label: string;
    icon: keyof typeof Ionicons.glyphMap;
    iconFocused: keyof typeof Ionicons.glyphMap;
  }
> = {
  podcasts: {
    label: 'Podcasts',
    icon: 'radio-outline',
    iconFocused: 'radio',
  },
  playlists: {
    label: 'Playlists',
    icon: 'list-outline',
    iconFocused: 'list',
  },
  add: {
    label: 'Add',
    icon: 'add',
    iconFocused: 'add',
  },
  downloads: {
    label: 'Downloads',
    icon: 'download-outline',
    iconFocused: 'download',
  },
  notes: {
    label: 'Notes',
    icon: 'document-text-outline',
    iconFocused: 'document-text',
  },
  more: {
    label: 'More',
    icon: 'ellipsis-horizontal',
    iconFocused: 'ellipsis-horizontal',
  },
};

const TAB_LABEL_FONT_SIZE = 10;

// Bottom tabs hand every header the launch window (SafeAreaProviderCompat.initialMetrics),
// which never updates; without `layout` the header measures its own frame, so its height and
// title width follow folds, unfolds and rotation.
function renderTabHeader({ options, route }: BottomTabHeaderProps) {
  return <Header {...options} title={getHeaderTitle(options, route.name)} />;
}

// WeakMap cache keyed by (episodes, silentStreamCacheById) identity so 2Hz playback ticks
// never walk the entire episodes array inside the tab badge selector.
const activeDownloadsCountCache = new WeakMap<
  readonly Episode[],
  WeakMap<Record<string, boolean>, number>
>();

export function countActiveDownloadsCached(
  episodes: readonly Episode[],
  silentStreamCacheById: Record<string, boolean>
): number {
  let bySilent = activeDownloadsCountCache.get(episodes);
  if (!bySilent) {
    bySilent = new WeakMap<Record<string, boolean>, number>();
    activeDownloadsCountCache.set(episodes, bySilent);
  }
  const cached = bySilent.get(silentStreamCacheById);
  if (cached !== undefined) {
    return cached;
  }
  let count = 0;
  for (let i = 0; i < episodes.length; i++) {
    const e = episodes[i];
    if (
      (e.downloadStatus === 'downloading' || e.downloadStatus === 'queued') &&
      !silentStreamCacheById[e.id]
    ) {
      count++;
    }
  }
  bySilent.set(silentStreamCacheById, count);
  return count;
}

/**
 * Exact Downcast 6-Tab Mobile Navigation Layout:
 *   Podcasts | Playlists | Add | Downloads | Notes | More
 * With Downcast's persistent Mini-Player docked directly above the tab bar.
 */
export default function TabsLayout() {
  const insets = useSafeAreaInsets();
  const segments = useSegments();
  const theme = usePineTheme();
  const { width: windowWidth } = useWindowDimensions();
  const headerTitleSize = useHeaderTitleFontSize(PINE_TYPOGRAPHY.screenHeader.fontSize);
  const menusFactor = useTextScale();
  const phoneScale = usePhoneFontScale();
  const activeDownloadsCount = usePineStore((s) =>
    s.settings.showTabBadges
      ? countActiveDownloadsCached(s.episodes, s.silentStreamCacheById)
      : 0
  );

  // Keep MiniPlayerBar mounted while the tabs are covered, so the tab screen keeps its geometry
  // during modal presentations and comes back without a 76pt jump on pop or interactive iOS
  // swipe-back. `active={showTabMiniPlayer}` freezes its live tick selectors (and hides it from
  // assistive tech) whenever a pushed detail screen, which shows its own bar, or a modal
  // (/player) covers the tabs.
  const rootSeg = (segments as string[])[0];
  const showTabMiniPlayer = !rootSeg || rootSeg === '(tabs)';

  return (
    // Expo SDK 58 replaces deprecated `freezeOnBlur` (no-op in expo-router ~58) with React 19
    // `<Activity>` via `activityEnabled` (default threshold 1 on Tabs), hiding blurred tabs
    // while keeping `tabBar` (MiniPlayerBar + Downloads badge) live.
    <Tabs
      activityEnabled
      tabBar={({ state, emitter, navigateToTab, insets: tabInsets }) => (
        <View
          style={{
            backgroundColor: theme.colors.tabBarBackground,
          }}
        >
          <MiniPlayerBar active={showTabMiniPlayer} />
          <View
            style={[
              styles.tabBar,
              {
                backgroundColor: theme.colors.tabBarBackground,
                borderTopColor: theme.colors.separator,
                paddingBottom: Math.max(tabInsets.bottom || insets.bottom, 6),
                // The background spans the window; the tabs stay clear of a side camera.
                ...horizontalSafePadding(insets),
              },
            ]}
          >
            {state.routes.map((route, index, routes) => {
              const meta = TAB_META[route.name];
              if (!meta) return null;
              const isFocused = state.index === index;
              const color = isFocused
                ? theme.colors.accent
                : theme.colors.textSecondary;

              const badgeCount = route.name === 'downloads' ? activeDownloadsCount : 0;
              // Chrome, raised by Text Size no further than the widest label fits its tab
              // (Android's shrink to fit has no floor). Only then does the label keep to one
              // line; at 100% it is exactly as before Text Size.
              const tabCount = routes.filter((r) => TAB_META[r.name]).length;
              const labelMaxScale = tabLabelMaxScale(
                (windowWidth - insets.left - insets.right) / Math.max(1, tabCount),
                TAB_LABEL_FONT_SIZE
              );
              const labelRaised = chromeAppFactor(menusFactor, phoneScale, labelMaxScale) > 1;

              const onPress = () => {
                const event = emitter.emit({
                  type: 'tabPress',
                  target: route.key,
                  canPreventDefault: true,
                });
                if (!isFocused && !event.defaultPrevented) {
                  navigateToTab(route.key);
                }
              };

              return (
                <TouchableOpacity
                  key={route.key}
                  accessibilityRole="button"
                  accessibilityState={isFocused ? { selected: true } : {}}
                  accessibilityLabel={meta.label}
                  onPress={onPress}
                  activeOpacity={0.7}
                  style={styles.tabItem}
                >
                  <View style={styles.iconWrap}>
                    <Ionicons
                      name={isFocused ? meta.iconFocused : meta.icon}
                      size={route.name === 'add' ? 27 : 23}
                      color={color}
                    />
                    {badgeCount > 0 ? (
                      <View
                        style={[
                          styles.badge,
                          { backgroundColor: theme.colors.accent },
                        ]}
                      >
                        <Text
                          chrome
                          style={[
                            styles.badgeText,
                            { color: theme.colors.accentText },
                          ]}
                        >
                          {badgeCount > 99 ? '99+' : String(badgeCount)}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                  <Text
                    chrome={labelMaxScale}
                    numberOfLines={labelRaised ? 1 : undefined}
                    adjustsFontSizeToFit={labelRaised}
                    style={[styles.tabLabel, { color }]}
                  >
                    {meta.label}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
        </View>
      )}
      screenOptions={{
        header: renderTabHeader,
        // A tab root has no back button. The default mode still reserves 80 pt a side for a
        // labeled one, which with iPhone Duo's side bar leaves the title about 100 pt.
        headerBackButtonDisplayMode: 'minimal',
        headerStyle: {
          backgroundColor: theme.colors.headerBackground,
        },
        headerTitleStyle: {
          color: theme.colors.text,
          ...PINE_TYPOGRAPHY.screenHeader,
          fontSize: headerTitleSize,
        },
        headerTintColor: theme.colors.accent,
        headerShadowVisible: true,
      }}
    >
      <Tabs.Screen name="podcasts" options={{ title: 'Podcasts' }} />
      <Tabs.Screen name="playlists" options={{ title: 'Playlists' }} />
      <Tabs.Screen name="add" options={{ title: 'Add Podcasts' }} />
      <Tabs.Screen name="downloads" options={{ title: 'Downloads' }} />
      <Tabs.Screen name="notes" options={{ title: 'Notes', headerShown: false }} />
      <Tabs.Screen name="more" options={{ title: 'More' }} />
    </Tabs>
  );
}

const styles = StyleSheet.create({
  tabBar: {
    flexDirection: 'row',
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 6,
  },
  tabItem: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconWrap: {
    position: 'relative',
    alignItems: 'center',
    justifyContent: 'center',
    height: 26,
  },
  badge: {
    position: 'absolute',
    top: -4,
    right: -14,
    minWidth: 18,
    height: 16,
    borderRadius: 8,
    paddingHorizontal: 4,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badgeText: {
    fontSize: 9.5,
    fontWeight: '800',
    fontVariant: ['tabular-nums'],
  },
  tabLabel: {
    fontSize: TAB_LABEL_FONT_SIZE,
    fontWeight: '500',
    marginTop: 2,
  },
});

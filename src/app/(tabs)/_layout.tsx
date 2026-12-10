import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Tabs } from 'expo-router';
import type { BottomTabHeaderProps } from 'expo-router/js-tabs';
import { Header, getHeaderTitle } from 'expo-router/react-navigation';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { usePineStore } from '../../store/usePineStore';
import { PINE_TYPOGRAPHY, usePineTheme } from '../../theme/theme';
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

// Bottom tabs hand every header the launch window (SafeAreaProviderCompat.initialMetrics),
// which never updates; without `layout` the header measures its own frame, so its height and
// title width follow folds, unfolds and rotation.
function renderTabHeader({ options, route }: BottomTabHeaderProps) {
  return <Header {...options} title={getHeaderTitle(options, route.name)} />;
}

/**
 * Exact Downcast 6-Tab Mobile Navigation Layout:
 *   Podcasts | Playlists | Add | Downloads | Notes | More
 * With Downcast's persistent Mini-Player docked directly above the tab bar.
 */
export default function TabsLayout() {
  const insets = useSafeAreaInsets();
  const settings = usePineStore((s) => s.settings);
  const episodes = usePineStore((s) => s.episodes);
  const silentStreamCacheById = usePineStore((s) => s.silentStreamCacheById);
  const theme = usePineTheme(settings.theme);

  const activeDownloadsCount = episodes.filter(
    (e) =>
      (e.downloadStatus === 'downloading' || e.downloadStatus === 'queued') &&
      !silentStreamCacheById[e.id]
  ).length;

  return (
    <Tabs
      tabBar={({ state, emitter, navigateToTab, insets: tabInsets }) => (
        <View
          style={{
            backgroundColor: theme.colors.tabBarBackground,
          }}
        >
          <MiniPlayerBar />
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
            {state.routes.map((route, index) => {
              const meta = TAB_META[route.name];
              if (!meta) return null;
              const isFocused = state.index === index;
              const color = isFocused
                ? theme.colors.accent
                : theme.colors.textSecondary;

              const badgeCount =
                settings.showTabBadges && route.name === 'downloads'
                  ? activeDownloadsCount
                  : 0;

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
                  <Text style={[styles.tabLabel, { color }]}>{meta.label}</Text>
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
    fontSize: 10,
    fontWeight: '500',
    marginTop: 2,
  },
});

import { subscribedShows } from '../../engine/library/hiddenShows';
import React, { useMemo } from 'react';
import {
  Alert,
  Linking,
  Platform,
  ScrollView,
  Share,
  StyleSheet,
  View,
} from 'react-native';
import { Text } from '../../components/ScaledText';
import { usePineStore } from '../../store/usePineStore';
import { PINE_TYPOGRAPHY, usePineTheme } from '../../theme/theme';
import { GroupedSection, SettingsRow } from '../../components/DowncastUI';
import { PodcastArtwork } from '../../components/PodcastArtwork';
import { useReadableContentStyle } from '../../components/safeLayout';

const AVAILABLE_SHORTCUTS: Array<{ label: string; url: string }> = [
  { label: 'Next', url: 'spruce://next' },
  { label: 'Pause', url: 'spruce://pause' },
  { label: 'Play', url: 'spruce://play' },
  { label: 'Previous', url: 'spruce://previous' },
  { label: 'Set Speed', url: 'spruce://set-speed?rate=1.5' },
  { label: 'Skip Back', url: 'spruce://skip-back' },
  { label: 'Skip Back Custom', url: 'spruce://skip-back?seconds=30' },
  { label: 'Skip Forward', url: 'spruce://skip-forward' },
  { label: 'Skip Forward Custom', url: 'spruce://skip-forward?seconds=30' },
  { label: 'Slow Down', url: 'spruce://slow-down' },
  { label: 'Speed Up', url: 'spruce://speed-up' },
];

/**
 * Exact Downcast `More → Siri Shortcuts` Screen (Screenshot 8):
 *  - INSTALLED SHORTCUTS explanatory header
 *  - AVAILABLE SHORTCUTS exact list: Next, Pause, Play, Previous, Set Speed,
 *    Skip Back, Skip Back Custom, Skip Forward, Skip Forward Custom, Slow Down, Speed Up
 *  - Plus per-Playlist and per-Podcast "Play" shortcuts
 */
export default function ShortcutsSettingsScreen() {
  const playlists = usePineStore((s) => s.playlists);
  const allPodcasts = usePineStore((s) => s.podcasts);
  const podcasts = useMemo(() => subscribedShows(allPodcasts), [allPodcasts]);
  const settings = usePineStore((s) => s.settings);
  const theme = usePineTheme(settings.theme);
  const readableContent = useReadableContentStyle();

  const shareShortcutUrl = (label: string, url: string) => {
    const howTo =
      Platform.OS === 'ios'
        ? `In Apple Shortcuts, add an "Open URLs" action with this link to trigger "${label}" via Siri.`
        : `Add this deep link to your launcher, Tasker, or Android Automation app to trigger "${label}".`;
    Alert.alert(label, `Shortcut URL:\n${url}\n\n${howTo}`, [
      {
        text: 'Test Now',
        onPress: () =>
          Linking.openURL(url).catch((err) =>
            Alert.alert(
              'Unable to Open Shortcut',
              err instanceof Error ? err.message : `Could not open ${url}`
            )
          ),
      },
      {
        text: 'Share / Copy URL',
        onPress: () => Share.share({ message: url, title: label }).catch(() => {}),
      },
      { text: 'Close', style: 'cancel' },
    ]);
  };

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.groupedBackground }}
      contentContainerStyle={[{ paddingBottom: 48 }, readableContent]}
    >
      <View style={styles.introBlock}>
        <Text style={[styles.introHeading, { color: theme.colors.textSecondary }]}>
          HOW SHORTCUTS WORK
        </Text>
        <Text style={[styles.introBody, { color: theme.colors.textSecondary }]}>
          The “play” and “pause” shortcuts can be performed at any time. That
          includes the podcast &amp; playlist specific “play” shortcuts. All other
          shortcuts require Spruce to be running.
        </Text>
      </View>

      <GroupedSection title="Available Shortcuts" theme={theme}>
        {AVAILABLE_SHORTCUTS.map((item, idx) => (
          <SettingsRow
            key={item.label}
            title={item.label}
            showChevron={false}
            onPress={() => shareShortcutUrl(item.label, item.url)}
            isLast={idx === AVAILABLE_SHORTCUTS.length - 1}
            theme={theme}
          />
        ))}
      </GroupedSection>

      {playlists.length > 0 ? (
        <GroupedSection title="Playlist Shortcuts" theme={theme}>
          {playlists.map((pl, idx) => {
            const url = `spruce://play-playlist/${encodeURIComponent(pl.id)}`;
            return (
              <SettingsRow
                key={pl.id}
                title={`Play "${pl.name}"`}
                onPress={() => shareShortcutUrl(`Play ${pl.name}`, url)}
                isLast={idx === playlists.length - 1}
                theme={theme}
              />
            );
          })}
        </GroupedSection>
      ) : null}

      {podcasts.length > 0 ? (
        <GroupedSection title="Podcast Shortcuts" theme={theme}>
          {podcasts.map((pod, idx) => {
            const url = `spruce://play-podcast/${encodeURIComponent(pod.id)}`;
            const artUri = pod.settings.customArtworkUrl || pod.artworkUrl;
            return (
              <SettingsRow
                key={pod.id}
                leftElement={
                  <PodcastArtwork
                    uri={artUri}
                    title={pod.title}
                    size={36}
                    radius={6}
                    theme={theme}
                    isImportedMedia={pod.isImportedMedia}
                  />
                }
                title={`Play "${pod.title}"`}
                onPress={() => shareShortcutUrl(`Play ${pod.title}`, url)}
                isLast={idx === podcasts.length - 1}
                theme={theme}
              />
            );
          })}
        </GroupedSection>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  introBlock: {
    paddingHorizontal: 16,
    paddingTop: 18,
    paddingBottom: 6,
  },
  introHeading: {
    ...PINE_TYPOGRAPHY.sectionHeading,
    marginBottom: 8,
  },
  introBody: {
    fontSize: 14,
    lineHeight: 20,
  },
});

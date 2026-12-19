import React from 'react';
import { Alert, Linking, Platform, ScrollView, StyleSheet, View } from 'react-native';
import { Text } from '../../components/ScaledText';
import { usePineStore } from '../../store/usePineStore';
import { usePineTheme } from '../../theme/theme';
import { GroupedSection, SettingsRow } from '../../components/DowncastUI';
import { PineLogo } from '../../components/PineLogo';
import { shareTextAsFile } from '../../engine/downloads/downloadManager';
import { useReadableContentStyle } from '../../components/safeLayout';
import { YOUTUBE_TERMS_LINKS } from '../../engine/playback/youtubeTerms';
import { APP_VERSION_LABEL } from '../../engine/utils/installedAppVersion';
import { formatSpeedRange } from '../../engine/playback/speedSteps';

export default function AboutDiagnosticsScreen() {
  const logs = usePineStore((s) => s.logs);
  const settings = usePineStore((s) => s.settings);
  const clearLogs = usePineStore((s) => s.clearLogs);
  const theme = usePineTheme(settings.theme);
  const readableContent = useReadableContentStyle();

  const handleExportLogs = async () => {
    try {
      const content = logs
        .map(
          (l) =>
            `[${new Date(l.timestamp).toISOString()}] [${l.level.toUpperCase()}] [${l.category}] ${l.message}`
        )
        .join('\n');
      await shareTextAsFile(
        'spruce-diagnostic-log.txt',
        content || 'No diagnostic logs recorded yet.',
        'text/plain',
        'Export Spruce Diagnostic Log'
      );
    } catch (err) {
      Alert.alert('Export Error', err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.groupedBackground }}
      contentContainerStyle={[{ paddingBottom: 40 }, readableContent]}
    >
      <View
        style={[
          styles.hero,
          {
            backgroundColor: theme.colors.surface,
            borderBottomColor: theme.colors.separator,
          },
        ]}
      >
        <PineLogo size={76} rounded />
        <Text style={[styles.appName, { color: theme.colors.text }]}>Spruce</Text>
        <Text style={[styles.version, { color: theme.colors.textSecondary }]}>
          Version {APP_VERSION_LABEL} • {Platform.OS === 'ios' ? 'iOS' : 'Android'} • GPL-3.0-or-later
        </Text>
        <Text style={[styles.tagline, { color: theme.colors.textTertiary }]}>
          Open-source podcast player with smart playlists, offline downloads, and
          private on-device listening controls.
        </Text>
      </View>

      <GroupedSection
        title="Player Gestures & Controls"
        footer={
          settings.gesturesEnabled
            ? `Swipe skip currently requires ${settings.singleFingerSwipeSkip ? '1 finger' : '2 fingers'} (configurable in Settings → Player).`
            : 'Player gestures are currently turned off in Settings → Player.'
        }
        theme={theme}
      >
        <SettingsRow
          icon="finger-print-outline"
          title="Double-Tap Center or 2-Finger Tap (2x)"
          subtitle="Toggle Play / Pause without looking at controls"
          theme={theme}
        />
        <SettingsRow
          icon="arrow-forward-outline"
          title="Tap Right Side of Player"
          subtitle="Jump forward 10s; keep tapping to escalate (30s, 1m, 2m, 3m, 5m+)"
          theme={theme}
        />
        <SettingsRow
          icon="arrow-back-outline"
          title="Tap Left Side of Player"
          subtitle="Jump backward 10s; keep tapping to escalate (30s, 1m, 2m, 3m, 5m+)"
          theme={theme}
        />
        <SettingsRow
          icon="swap-horizontal-outline"
          title={
            settings.singleFingerSwipeSkip
              ? '1-Finger Swipe Left / Right'
              : '2-Finger Swipe Left / Right'
          }
          subtitle={`Skip backward ${settings.skipBackwardSeconds}s or forward ${settings.skipForwardSeconds}s`}
          theme={theme}
        />
        <SettingsRow
          icon="play-skip-forward-outline"
          title={
            settings.showSkipButtonsOnPlayer
              ? 'Transport Controls: Chapter & Episode Skip'
              : 'Transport Controls: -30s / +30s Quick Skip'
          }
          subtitle={
            settings.showSkipButtonsOnPlayer
              ? 'Switch back to 30s quick skip in Settings → Player → Skip Buttons on Player'
              : 'Switch to previous/next chapter & episode skip in Settings → Player → Skip Buttons on Player'
          }
          theme={theme}
        />
        <SettingsRow
          icon="speedometer-outline"
          title="Speed (1¼X) & Smart Speed (⚡)"
          subtitle={`${formatSpeedRange('audio')} audio, ${formatSpeedRange('video')} feed video (YouTube uses its own speed control). Hold for presets. ⚡ trims silence.`}
          subtitleNumberOfLines={0}
          isLast
          theme={theme}
        />
      </GroupedSection>

      <GroupedSection title="Website & Support" theme={theme}>
        <SettingsRow
          icon="globe-outline"
          title="Spruce Website"
          value="spruceapp.fm"
          onPress={() => Linking.openURL('https://spruceapp.fm').catch(() => {})}
          isLast
          theme={theme}
        />
      </GroupedSection>

      <GroupedSection
        title="Videos From YouTube"
        footer="Watch Video plays YouTube videos in YouTube's own player. YouTube's terms and Google's privacy policy apply to them, as do Spruce's terms."
        theme={theme}
      >
        {YOUTUBE_TERMS_LINKS.map((link, index) => (
          <SettingsRow
            key={link.url}
            icon="document-text-outline"
            title={link.label}
            onPress={() => Linking.openURL(link.url).catch(() => {})}
            isLast={index === YOUTUBE_TERMS_LINKS.length - 1}
            theme={theme}
          />
        ))}
      </GroupedSection>

      <GroupedSection
        title={`Diagnostic Log (${logs.length} entries)`}
        footer="Export local diagnostic logs for troubleshooting feed parsing, downloads, device sync, or server sync."
        theme={theme}
      >
        <SettingsRow
          icon="share-outline"
          title="Export Diagnostic Log File"
          onPress={handleExportLogs}
          theme={theme}
        />
        <SettingsRow
          icon="trash-outline"
          title="Clear Diagnostic Logs"
          destructive
          showChevron={false}
          onPress={() => {
            if (logs.length === 0) return;
            Alert.alert('Clear Diagnostic Logs', 'Delete all recorded diagnostic log entries?', [
              { text: 'Cancel', style: 'cancel' },
              {
                text: 'Clear',
                style: 'destructive',
                onPress: () => clearLogs().catch(() => {}),
              },
            ]);
          }}
          isLast={logs.length === 0}
          theme={theme}
        />

        {logs.slice(0, 20).map((entry, idx) => (
          <View
            key={entry.id}
            style={[
              styles.logRow,
              idx < Math.min(20, logs.length) - 1 && {
                borderBottomWidth: StyleSheet.hairlineWidth,
                borderBottomColor: theme.colors.separator,
              },
            ]}
          >
            <Text style={[styles.logMeta, { color: theme.colors.textTertiary }]}>
              {new Date(entry.timestamp).toLocaleTimeString()} • {entry.category}
            </Text>
            <Text
              style={[
                styles.logMsg,
                {
                  color:
                    entry.level === 'error'
                      ? theme.colors.destructive
                      : entry.level === 'warn'
                        ? theme.colors.warning
                        : theme.colors.textSecondary,
                },
              ]}
            >
              {entry.message}
            </Text>
          </View>
        ))}
      </GroupedSection>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  hero: {
    alignItems: 'center',
    paddingVertical: 24,
    paddingHorizontal: 24,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  appName: { fontSize: 22, fontWeight: '800', marginTop: 12 },
  version: { fontSize: 13, marginTop: 3 },
  tagline: {
    fontSize: 12.5,
    textAlign: 'center',
    lineHeight: 18,
    marginTop: 8,
  },
  logRow: {
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  logMeta: { fontSize: 11, fontVariant: ['tabular-nums'] },
  logMsg: { fontSize: 12.5, marginTop: 2 },
});

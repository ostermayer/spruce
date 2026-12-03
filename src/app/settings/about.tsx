import React from 'react';
import { Alert, ScrollView, StyleSheet, Text, View } from 'react-native';
import { usePineStore } from '../../store/usePineStore';
import { usePineTheme } from '../../theme/theme';
import { GroupedSection, SettingsRow } from '../../components/DowncastUI';
import { PineLogo } from '../../components/PineLogo';
import { shareTextAsFile } from '../../engine/downloads/downloadManager';

export default function AboutDiagnosticsScreen() {
  const logs = usePineStore((s) => s.logs);
  const settings = usePineStore((s) => s.settings);
  const clearLogs = usePineStore((s) => s.clearLogs);
  const theme = usePineTheme(settings.theme);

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
      contentContainerStyle={{ paddingBottom: 40 }}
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
          Version 1.0.0 • iOS & Android • GPL-3.0-or-later
        </Text>
        <Text style={[styles.tagline, { color: theme.colors.textTertiary }]}>
          Open-source AntennaPod-inspired podcast engine wrapped in Downcast's
          utilitarian power-user mobile interface.
        </Text>
      </View>

      <GroupedSection title="Downcast Player Gesture Guide" theme={theme}>
        <SettingsRow
          icon="finger-print-outline"
          title="Double-Tap Notes or Artwork"
          subtitle="Toggle Play / Pause without looking at controls"
          theme={theme}
        />
        <SettingsRow
          icon="arrow-forward-outline"
          title={
            settings.singleFingerSwipeSkip
              ? 'Single-Finger Swipe Right'
              : 'Two-Finger Swipe Right'
          }
          subtitle={`Skip forward ${settings.skipForwardSeconds}s`}
          theme={theme}
        />
        <SettingsRow
          icon="arrow-back-outline"
          title={
            settings.singleFingerSwipeSkip
              ? 'Single-Finger Swipe Left'
              : 'Two-Finger Swipe Left'
          }
          subtitle={`Skip backward ${settings.skipBackwardSeconds}s`}
          theme={theme}
        />
        <SettingsRow
          icon="speedometer-outline"
          title="Speed (1¼X) & Smart Speed (⚡)"
          subtitle="Tap speed for granular 0.5x–2.0x audio (3.0x video) & Smart Speed; hold speed to cycle presets; tap ⚡ to toggle silence trimming"
          isLast
          theme={theme}
        />
      </GroupedSection>

      <GroupedSection
        title={`Diagnostic Log (${logs.length} entries)`}
        footer="Export local diagnostic logs for troubleshooting feed parsing, downloads, Pear P2P sync, or gPodder sync (just like Downcast's Submit Log File)."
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

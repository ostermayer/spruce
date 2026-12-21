import { subscribedShows } from '../../engine/library/hiddenShows';
import React, { useMemo } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { Text } from '../../components/ScaledText';
import { selectPodcastsById, usePineStore } from '../../store/usePineStore';
import { usePineTheme } from '../../theme/theme';
import { GroupedSection } from '../../components/DowncastUI';
import { PodcastArtwork } from '../../components/PodcastArtwork';
import { resolvePodcastArtwork } from '../../engine/utils/artwork';
import { formatDurationCompact } from '../../engine/utils/formatters';
import { useReadableContentStyle } from '../../components/safeLayout';

/**
 * AntennaPod-inspired Listening Statistics view.
 */
export default function ListeningStatsScreen() {
  const stats = usePineStore((s) => s.stats);
  const allPodcasts = usePineStore((s) => s.podcasts);
  const podcasts = useMemo(() => subscribedShows(allPodcasts), [allPodcasts]);
  const episodes = usePineStore((s) => s.episodes);
  const themePref = usePineStore((s) => s.settings.theme);
  const smartSpeedSavedSeconds = usePineStore((s) => s.smartSpeedSavedSeconds);
  const theme = usePineTheme(themePref);
  const readableContent = useReadableContentStyle();

  const subscribedCount = useMemo(
    () => podcasts.filter((p) => !p.isImportedMedia).length,
    [podcasts]
  );

  const smartSpeedSavedLabel = useMemo(() => {
    const s = Math.max(0, Math.round(smartSpeedSavedSeconds || 0));
    if (s < 60) return `${s}s`;
    return formatDurationCompact(s * 1000);
  }, [smartSpeedSavedSeconds]);

  const podcastsById = useMemo(() => selectPodcastsById(podcasts), [podcasts]);

  const summary = useMemo(() => {
    const entries = Object.values(stats);
    const totalSeconds = entries.reduce((sum, e) => sum + e.totalListenedSeconds, 0);
    const totalCompleted = entries.reduce((sum, e) => sum + e.episodesCompleted, 0);
    const playedEpisodes = episodes.filter((e) => e.isPlayed).length;
    const sorted = [...entries]
      .filter((e) => podcastsById[e.podcastId] && (e.totalListenedSeconds > 0 || e.episodesCompleted > 0))
      .sort((a, b) => b.totalListenedSeconds - a.totalListenedSeconds);
    const maxSec = sorted[0]?.totalListenedSeconds || 1;

    return {
      totalSeconds,
      totalCompleted: Math.max(totalCompleted, playedEpisodes),
      sorted,
      maxSec,
    };
  }, [stats, episodes, podcastsById]);

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.groupedBackground }}
      contentContainerStyle={[{ paddingBottom: 40 }, readableContent]}
    >
      {/* Top KPI Cards */}
      <View style={styles.kpiRow}>
        <View
          style={[
            styles.kpiCard,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.separator,
            },
          ]}
        >
          <Text style={[styles.kpiValue, { color: theme.colors.accent }]}>
            {summary.totalSeconds > 0
              ? formatDurationCompact(summary.totalSeconds * 1000)
              : '0m'}
          </Text>
          <Text style={[styles.kpiLabel, { color: theme.colors.textSecondary }]}>
            Time Listened
          </Text>
        </View>

        <View
          style={[
            styles.kpiCard,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.separator,
            },
          ]}
        >
          <Text style={[styles.kpiValue, { color: theme.colors.accent }]}>
            {summary.totalCompleted}
          </Text>
          <Text style={[styles.kpiLabel, { color: theme.colors.textSecondary }]}>
            Completed
          </Text>
        </View>

        <View
          style={[
            styles.kpiCard,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.separator,
            },
          ]}
        >
          <Text style={[styles.kpiValue, { color: theme.colors.accent }]}>
            {subscribedCount}
          </Text>
          <Text style={[styles.kpiLabel, { color: theme.colors.textSecondary }]}>
            Subscribed
          </Text>
        </View>
      </View>

      <View style={[styles.kpiRow, { paddingTop: 10 }]}>
        <View
          style={[
            styles.kpiCard,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.separator,
            },
          ]}
        >
          <Text style={[styles.kpiValue, { color: theme.colors.accent }]}>
            {smartSpeedSavedLabel}
          </Text>
          <Text style={[styles.kpiLabel, { color: theme.colors.textSecondary }]}>
            Saved by Smart Speed (Dead-Air Trimming)
          </Text>
        </View>
      </View>

      <GroupedSection title="Top Shows by Listening Time" theme={theme}>
        {summary.sorted.length === 0 ? (
          <View style={styles.emptyBox}>
            <Text style={{ color: theme.colors.textSecondary, fontSize: 13.5 }}>
              Start listening to episodes to track your podcast listening statistics.
            </Text>
          </View>
        ) : (
          summary.sorted.map((entry, idx) => {
            const pod = podcastsById[entry.podcastId];
            const pct = Math.max(4, Math.round((entry.totalListenedSeconds / summary.maxSec) * 100));
            return (
              <View
                key={entry.podcastId}
                style={[
                  styles.statRow,
                  idx < summary.sorted.length - 1 && {
                    borderBottomWidth: StyleSheet.hairlineWidth,
                    borderBottomColor: theme.colors.separator,
                  },
                ]}
              >
                <PodcastArtwork
                  uri={resolvePodcastArtwork(pod)}
                  title={pod?.title ?? 'Podcast'}
                  size={42}
                  radius={6}
                  theme={theme}
                  isImportedMedia={pod?.isImportedMedia}
                />
                <View style={{ flex: 1, marginLeft: 11 }}>
                  <View style={styles.statTopLine}>
                    <Text
                      numberOfLines={1}
                      style={[styles.statTitle, { color: theme.colors.text }]}
                    >
                      {pod?.title ?? 'Unsubscribed Show'}
                    </Text>
                    <Text style={[styles.statVal, { color: theme.colors.accent }]}>
                      {formatDurationCompact(entry.totalListenedSeconds * 1000)}
                    </Text>
                  </View>
                  <View
                    style={[
                      styles.barTrack,
                      { backgroundColor: theme.colors.scrubberTrack },
                    ]}
                  >
                    <View
                      style={[
                        styles.barFill,
                        {
                          width: `${pct}%`,
                          backgroundColor: theme.colors.accent,
                        },
                      ]}
                    />
                  </View>
                  <Text
                    style={{
                      fontSize: 11.5,
                      color: theme.colors.textTertiary,
                      marginTop: 3,
                    }}
                  >
                    {entry.episodesCompleted} episode
                    {entry.episodesCompleted === 1 ? '' : 's'} finished
                  </Text>
                </View>
              </View>
            );
          })
        )}
      </GroupedSection>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  kpiRow: {
    flexDirection: 'row',
    gap: 10,
    paddingHorizontal: 14,
    paddingTop: 16,
  },
  kpiCard: {
    flex: 1,
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 14,
    paddingHorizontal: 8,
    alignItems: 'center',
  },
  kpiValue: { fontSize: 20, fontWeight: '800', fontVariant: ['tabular-nums'] },
  kpiLabel: { fontSize: 11.5, fontWeight: '600', marginTop: 4 },
  emptyBox: { padding: 20, alignItems: 'center' },
  statRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 11,
  },
  statTopLine: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
  },
  statTitle: { fontSize: 14, fontWeight: '600', flex: 1 },
  statVal: { fontSize: 12.5, fontWeight: '700', fontVariant: ['tabular-nums'] },
  barTrack: {
    height: 5,
    borderRadius: 3,
    marginTop: 6,
    overflow: 'hidden',
  },
  barFill: { height: '100%', borderRadius: 3 },
});

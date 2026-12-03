import React, { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Platform,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useNavigation } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { usePineStore } from '../../store/usePineStore';
import { usePineTheme } from '../../theme/theme';
import { GroupedSection, SettingsRow } from '../../components/DowncastUI';
import { PodcastArtwork } from '../../components/PodcastArtwork';
import { NotesCreditsModal } from '../../components/NotesPaywallModal';
import { hapticNotification, hapticSelection } from '../../engine/utils/haptics';
import { resolvePodcastArtwork } from '../../engine/utils/artwork';
import {
  buildCaptureInputFromStoreEpisode,
  computeEpisodeKey,
  daysUntil,
  formatArchiveMonthlyCost,
  formatArchiveSize,
  formatUsd,
  formatUsdFromMicros,
  hasUsableCredits,
  isPodcastExcludedFromNotes,
  NotesApiError,
  usePineNotesStore,
} from '../../engine/notes/notesService';

const MAX_BULK_ARCHIVE_EPISODES = 25;
const EXAMPLE_ARCHIVE_GB = 4.5; // ~100 hours of audio

/**
 * Archive Podcasts: keeps a private copy of your episodes so they stay available even if
 * the original publisher removes them. Plain-language pricing, live storage totals, and
 * per-podcast switches (every subscribed podcast is ON unless you turn it off).
 */
export default function ArchiveSettingsScreen() {
  const navigation = useNavigation();
  const settings = usePineStore((s) => s.settings);
  const podcasts = usePineStore((s) => s.podcasts);
  const episodes = usePineStore((s) => s.episodes);
  const theme = usePineTheme(settings.theme);

  const initialized = usePineNotesStore((s) => s.initialized);
  const wallet = usePineNotesStore((s) => s.wallet);
  const walletInvalid = usePineNotesStore((s) => s.walletInvalid);
  const archivePreferences = usePineNotesStore((s) => s.archivePreferences);
  const archivedEpisodes = usePineNotesStore((s) => s.archivedEpisodes);
  const archiveTotalBytes = usePineNotesStore((s) => s.archiveTotalBytes);
  const archiveMonthlyCostMicros = usePineNotesStore((s) => s.archiveMonthlyCostMicros);
  const archiveInGraceCount = usePineNotesStore((s) => s.archiveInGraceCount);
  const archiveEarliestGraceUntilMs = usePineNotesStore((s) => s.archiveEarliestGraceUntilMs);
  const archiveConfigured = usePineNotesStore((s) => s.archiveConfigured);
  const isRefreshingArchive = usePineNotesStore((s) => s.isRefreshingArchive);
  const initializeNotes = usePineNotesStore((s) => s.initializeNotes);
  const setArchiveEnabled = usePineNotesStore((s) => s.setArchiveEnabled);
  const setArchivePodcastExcluded = usePineNotesStore((s) => s.setArchivePodcastExcluded);
  const setAllArchivePodcastsEnabled = usePineNotesStore((s) => s.setAllArchivePodcastsEnabled);
  const refreshArchiveList = usePineNotesStore((s) => s.refreshArchiveList);
  const archiveEpisodeNow = usePineNotesStore((s) => s.archiveEpisodeNow);
  const removeArchivedEpisode = usePineNotesStore((s) => s.removeArchivedEpisode);

  const [creditsModalVisible, setCreditsModalVisible] = useState(false);
  const [podcastFilter, setPodcastFilter] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkProgress, setBulkProgress] = useState<string | null>(null);

  useLayoutEffect(() => {
    navigation.setOptions({ title: 'Archive Podcasts' });
  }, [navigation]);

  useEffect(() => {
    if (!initialized) {
      initializeNotes().catch(() => {});
    }
  }, [initialized, initializeNotes]);

  useEffect(() => {
    if (initialized && wallet.creditKey) {
      refreshArchiveList().catch(() => {});
    }
  }, [initialized, wallet.creditKey, refreshArchiveList]);

  const hasCredits = hasUsableCredits(wallet);
  const pricing = wallet.pricing;
  const graceDays = pricing.archiveGraceDays;
  const standardUsd = pricing.archiveUsdPerGbMonth;
  const sharedUsd = standardUsd / 2;

  const subscribedPodcasts = useMemo(
    () =>
      podcasts
        .filter((p) => !p.isImportedMedia && Boolean(p.feedUrl?.trim()))
        .slice()
        .sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' })),
    [podcasts]
  );

  const excludedCount = useMemo(
    () =>
      subscribedPodcasts.reduce(
        (count, pod) =>
          count +
          (isPodcastExcludedFromNotes(pod.feedUrl, archivePreferences.excludedFeedUrls) ? 1 : 0),
        0
      ),
    [subscribedPodcasts, archivePreferences.excludedFeedUrls]
  );

  const visiblePodcasts = useMemo(() => {
    const q = podcastFilter.trim().toLowerCase();
    if (!q) return subscribedPodcasts;
    return subscribedPodcasts.filter(
      (p) =>
        p.title.toLowerCase().includes(q) || (p.author?.toLowerCase().includes(q) ?? false)
    );
  }, [subscribedPodcasts, podcastFilter]);

  const graceDaysLeft =
    archiveEarliestGraceUntilMs !== null ? daysUntil(archiveEarliestGraceUntilMs) : graceDays;

  const exampleLow = (EXAMPLE_ARCHIVE_GB * sharedUsd).toFixed(2);
  const exampleHigh = (EXAMPLE_ARCHIVE_GB * standardUsd).toFixed(2);

  const sortedArchived = useMemo(
    () => archivedEpisodes.slice().sort((a, b) => b.archivedAtMs - a.archivedAtMs),
    [archivedEpisodes]
  );

  const handleToggleArchive = useCallback(
    (enabled: boolean) => {
      hapticSelection();
      setArchiveEnabled(enabled).catch(() => {});
      if (enabled && !hasCredits) {
        setCreditsModalVisible(true);
      }
    },
    [setArchiveEnabled, hasCredits]
  );

  const handleArchiveLatestUnplayed = useCallback(() => {
    if (bulkBusy) return;
    if (!hasCredits) {
      setCreditsModalVisible(true);
      return;
    }
    const archivedKeys = new Set(archivedEpisodes.map((e) => e.episodeKey));
    const candidates: ReturnType<typeof buildCaptureInputFromStoreEpisode>[] = [];
    for (const pod of subscribedPodcasts) {
      if (isPodcastExcludedFromNotes(pod.feedUrl, archivePreferences.excludedFeedUrls)) continue;
      const latest = episodes
        .filter((e) => e.podcastId === pod.id && !e.isPlayed && /^https?:\/\//i.test(e.mediaUrl))
        .sort((a, b) => b.pubDate - a.pubDate)[0];
      if (!latest) continue;
      const input = buildCaptureInputFromStoreEpisode(latest, pod);
      const key = computeEpisodeKey({
        feedUrl: input.feedUrl,
        guid: input.episodeGuid,
        mediaUrl: input.mediaUrl,
      });
      if (archivedKeys.has(key)) continue;
      candidates.push(input);
      if (candidates.length >= MAX_BULK_ARCHIVE_EPISODES) break;
    }

    if (candidates.length === 0) {
      Alert.alert(
        'Nothing New to Archive',
        'Your latest unplayed episodes are already archived, or no podcasts are turned on.'
      );
      return;
    }

    Alert.alert(
      'Archive Latest Unplayed Episodes?',
      `This archives the newest unplayed episode from ${candidates.length} podcast${
        candidates.length === 1 ? '' : 's'
      }. Storage is billed monthly from your credits.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Archive',
          onPress: async () => {
            setBulkBusy(true);
            let done = 0;
            let outOfCredits = false;
            for (const input of candidates) {
              setBulkProgress(`Archiving ${done + 1} of ${candidates.length}…`);
              try {
                const item = await archiveEpisodeNow(input);
                if (item) done += 1;
              } catch (err) {
                if (err instanceof NotesApiError && err.code === 'INSUFFICIENT_CREDITS') {
                  outOfCredits = true;
                  break;
                }
              }
            }
            setBulkBusy(false);
            setBulkProgress(null);
            hapticNotification(Haptics.NotificationFeedbackType.Success);
            if (outOfCredits) {
              Alert.alert(
                'Add Credits to Continue',
                done > 0
                  ? `Archived ${done} episode${done === 1 ? '' : 's'} before credits ran out.`
                  : 'Add credits to archive episodes.'
              );
              setCreditsModalVisible(true);
            } else {
              Alert.alert(
                'Archive Updated',
                done > 0
                  ? `Archived ${done} episode${done === 1 ? '' : 's'}.`
                  : "We couldn't archive those episodes right now. Please try again later."
              );
            }
          },
        },
      ]
    );
  }, [
    bulkBusy,
    hasCredits,
    archivedEpisodes,
    subscribedPodcasts,
    archivePreferences.excludedFeedUrls,
    episodes,
    archiveEpisodeNow,
  ]);

  const handleRemoveArchived = useCallback(
    (episodeKey: string, title: string) => {
      Alert.alert(
        'Remove from Archive?',
        `“${title}” will be removed from your archive. The episode stays in your library.`,
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: 'Remove',
            style: 'destructive',
            onPress: () => {
              removeArchivedEpisode(episodeKey).catch(() => {
                Alert.alert("Couldn't Remove", 'Please try again in a moment.');
              });
            },
          },
        ]
      );
    },
    [removeArchivedEpisode]
  );

  return (
    <View style={[styles.root, { backgroundColor: theme.colors.groupedBackground }]}>
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        contentInsetAdjustmentBehavior="never"
        keyboardShouldPersistTaps="handled"
        refreshControl={
          wallet.creditKey ? (
            <RefreshControl
              refreshing={false}
              onRefresh={() => {
                refreshArchiveList().catch(() => {});
              }}
              tintColor={theme.colors.textSecondary}
            />
          ) : undefined
        }
      >
        {walletInvalid ? (
          <View
            style={[
              styles.banner,
              { backgroundColor: theme.colors.warning + '22', borderColor: theme.colors.warning },
            ]}
            accessibilityRole="alert"
          >
            <Ionicons name="warning-outline" size={18} color={theme.colors.warning} />
            <Text style={[styles.bannerText, { color: theme.colors.text }]}>
              Your recovery key wasn't recognized. Restore a valid key or remove it.
            </Text>
          </View>
        ) : null}

        {archiveInGraceCount > 0 ? (
          <View
            style={[
              styles.banner,
              { backgroundColor: theme.colors.warning + '22', borderColor: theme.colors.warning },
            ]}
            accessibilityRole="alert"
          >
            <Ionicons name="time-outline" size={18} color={theme.colors.warning} />
            <View style={{ flex: 1 }}>
              <Text style={[styles.bannerTitle, { color: theme.colors.text }]}>
                Add credits within {graceDaysLeft} day{graceDaysLeft === 1 ? '' : 's'} to keep your
                archived episodes
              </Text>
              <Text style={[styles.bannerText, { color: theme.colors.textSecondary }]}>
                {archiveInGraceCount} episode{archiveInGraceCount === 1 ? ' is' : 's are'} waiting
                for credits. After the {graceDays}-day grace period they are removed.
              </Text>
            </View>
          </View>
        ) : null}

        {/* CREDITS */}
        <GroupedSection title="Credits" theme={theme}>
          <SettingsRow
            icon="flash-outline"
            title={formatUsdFromMicros(wallet.balanceMicros)}
            subtitle={
              hasCredits ? 'Pay only for what you use • Credits never expire' : 'Add credits to archive'
            }
            onPress={() => setCreditsModalVisible(true)}
            rightElement={
              <View style={[styles.addCreditsBtn, { backgroundColor: theme.colors.accent }]}>
                <Text style={[styles.addCreditsBtnText, { color: theme.colors.accentText }]}>
                  Add Credits
                </Text>
              </View>
            }
            isLast
            theme={theme}
          />
        </GroupedSection>

        {/* MASTER SWITCH */}
        <GroupedSection
          title="Archive"
          footer={
            archiveConfigured
              ? `We store every podcast episode you’ve ever downloaded from all your shows on your Archive List—unlike ${
                  Platform.OS === 'ios' ? 'iCloud' : 'Google Backup'
                }, which only keeps the podcasts currently in your player. Even after you delete downloads or a show goes offline, your archived episodes stay playable.\n\n$${standardUsd.toFixed(
                  2
                )} per GB per month — half off ($${sharedUsd.toFixed(
                  3
                )}/GB/month) when other listeners also archive the same episode.`
              : `We store every podcast episode you’ve ever downloaded from all your shows on your Archive List—unlike ${
                  Platform.OS === 'ios' ? 'iCloud' : 'Google Backup'
                }, which only keeps the podcasts currently in your player. Archiving is almost ready.`
          }
          theme={theme}
        >
          <SettingsRow
            icon="archive-outline"
            title="Archive Podcasts"
            subtitle="Keep every episode you download from your shows"
            switchValue={archivePreferences.enabled}
            onSwitchChange={handleToggleArchive}
            isLast
            theme={theme}
          />
        </GroupedSection>

        {/* STATUS */}
        <GroupedSection
          title="Your Archive"
          footer={`100 hours (~4.5 GB) is roughly $${exampleLow}–$${exampleHigh}/month • ${graceDays}-day grace period if credits reach ${formatUsd(
            0
          )}`}
          theme={theme}
        >
          <SettingsRow
            title="Episodes Archived"
            value={String(archivedEpisodes.length)}
            theme={theme}
          />
          <SettingsRow
            title="Storage Used"
            value={formatArchiveSize(archiveTotalBytes)}
            theme={theme}
          />
          <SettingsRow
            title="Estimated Cost"
            value={formatArchiveMonthlyCost(archiveMonthlyCostMicros)}
            isLast
            theme={theme}
          />
        </GroupedSection>

        {/* PODCASTS TO ARCHIVE */}
        <GroupedSection
          title="Archive List"
          footer={
            subscribedPodcasts.length > 0
              ? 'Every show you subscribe to is on your Archive List by default unless you uncheck it.'
              : undefined
          }
          theme={theme}
        >
          <View
            style={[
              styles.introRow,
              {
                borderBottomWidth: StyleSheet.hairlineWidth,
                borderBottomColor: theme.colors.separator,
              },
            ]}
          >
            <View style={{ flex: 1 }}>
              <Text style={[styles.introText, { color: theme.colors.textSecondary }]}>
                {subscribedPodcasts.length === 0
                  ? 'No subscribed podcasts yet'
                  : excludedCount > 0
                    ? `${excludedCount} of ${subscribedPodcasts.length} turned off`
                    : `All ${subscribedPodcasts.length} podcast${
                        subscribedPodcasts.length === 1 ? '' : 's'
                      } included`}
              </Text>
            </View>
            {excludedCount > 0 ? (
              <TouchableOpacity
                onPress={() => {
                  hapticSelection();
                  setAllArchivePodcastsEnabled().catch(() => {});
                }}
                style={[
                  styles.enableAllBtn,
                  { backgroundColor: theme.colors.accentSubtle, borderColor: theme.colors.border },
                ]}
                accessibilityRole="button"
                accessibilityLabel="Enable archiving for all podcasts"
              >
                <Text style={[styles.enableAllText, { color: theme.colors.accent }]}>
                  Enable All
                </Text>
              </TouchableOpacity>
            ) : null}
          </View>

          {subscribedPodcasts.length > 0 ? (
            <View
              style={[
                styles.filterWrap,
                {
                  borderBottomWidth: StyleSheet.hairlineWidth,
                  borderBottomColor: theme.colors.separator,
                },
              ]}
            >
              <Ionicons name="search" size={16} color={theme.colors.textTertiary} />
              <TextInput
                value={podcastFilter}
                onChangeText={setPodcastFilter}
                placeholder="Search podcasts"
                placeholderTextColor={theme.colors.textTertiary}
                style={[styles.filterInput, { color: theme.colors.text }]}
                autoCorrect={false}
                autoCapitalize="none"
                clearButtonMode="while-editing"
              />
            </View>
          ) : null}

          {subscribedPodcasts.length > 0 && visiblePodcasts.length === 0 ? (
            <View style={styles.emptyRow}>
              <Text style={[styles.emptyText, { color: theme.colors.textSecondary }]}>
                No podcasts match “{podcastFilter.trim()}”.
              </Text>
            </View>
          ) : (
            visiblePodcasts.map((pod, idx) => {
              const isExcluded = isPodcastExcludedFromNotes(
                pod.feedUrl,
                archivePreferences.excludedFeedUrls
              );
              return (
                <SettingsRow
                  key={pod.id}
                  leftElement={
                    <PodcastArtwork
                      uri={resolvePodcastArtwork(pod)}
                      title={pod.title}
                      size={34}
                      radius={7}
                      theme={theme}
                    />
                  }
                  title={pod.title}
                  subtitle={isExcluded ? 'Off' : undefined}
                  switchValue={!isExcluded}
                  onSwitchChange={(enabled) => {
                    hapticSelection();
                    setArchivePodcastExcluded(pod.feedUrl, !enabled).catch(() => {});
                  }}
                  isLast={idx === visiblePodcasts.length - 1}
                  theme={theme}
                />
              );
            })
          )}
        </GroupedSection>

        {/* ACTIONS */}
        <GroupedSection
          title="Actions"
          footer={bulkProgress ?? 'Archives the newest unplayed episode from each podcast that is turned on.'}
          theme={theme}
        >
          <SettingsRow
            icon="cloud-upload-outline"
            title="Archive Latest Unplayed Episodes"
            onPress={handleArchiveLatestUnplayed}
            rightElement={bulkBusy ? <ActivityIndicator size="small" /> : undefined}
            isLast
            theme={theme}
          />
        </GroupedSection>

        {/* ARCHIVED EPISODES */}
        {sortedArchived.length > 0 ? (
          <GroupedSection
            title={isRefreshingArchive ? 'Archived Episodes • Updating…' : 'Archived Episodes'}
            footer="Tap an episode to remove it from your archive."
            theme={theme}
          >
            {sortedArchived.slice(0, 50).map((item, idx, arr) => {
              const title = item.episodeTitle || 'Episode';
              const inGrace = item.status === 'grace';
              const subtitleParts = [
                item.podcastTitle,
                formatArchiveSize(item.bytes),
                inGrace && item.graceUntilMs
                  ? `Removed in ${daysUntil(item.graceUntilMs)} day${
                      daysUntil(item.graceUntilMs) === 1 ? '' : 's'
                    } without credits`
                  : item.isShared
                    ? 'Half price'
                    : undefined,
              ].filter(Boolean);
              return (
                <SettingsRow
                  key={item.episodeKey}
                  leftElement={
                    <PodcastArtwork
                      uri={item.artworkUrl}
                      title={item.podcastTitle ?? title}
                      size={34}
                      radius={7}
                      theme={theme}
                    />
                  }
                  title={title}
                  subtitle={subtitleParts.join(' • ')}
                  onPress={() => handleRemoveArchived(item.episodeKey, title)}
                  isLast={idx === arr.length - 1}
                  theme={theme}
                />
              );
            })}
          </GroupedSection>
        ) : null}
      </ScrollView>

      <NotesCreditsModal
        visible={creditsModalVisible}
        theme={theme}
        onClose={() => setCreditsModalVisible(false)}
        onTopupCompleted={() => {
          refreshArchiveList().catch(() => {});
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  scroll: { flex: 1 },
  content: { paddingBottom: 48 },
  banner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    marginHorizontal: 16,
    marginTop: 16,
    padding: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  bannerTitle: { fontSize: 15, fontWeight: '600', lineHeight: 20 },
  bannerText: { flex: 1, fontSize: 13, lineHeight: 18, marginTop: 2 },
  addCreditsBtn: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 8 },
  addCreditsBtnText: { fontSize: 13, fontWeight: '600' },
  introRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 11,
  },
  introText: { fontSize: 15, lineHeight: 20 },
  enableAllBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  enableAllText: { fontSize: 15, fontWeight: '600' },
  filterWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 9,
  },
  filterInput: { flex: 1, fontSize: 17, paddingVertical: 2 },
  emptyRow: { paddingHorizontal: 16, paddingVertical: 14 },
  emptyText: { fontSize: 15, lineHeight: 20 },
});

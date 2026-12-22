import { subscribedShows } from '../../engine/library/hiddenShows';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  View,
} from 'react-native';
import { Text, TextInput } from '../../components/ScaledText';
import { router, useLocalSearchParams, useNavigation } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { selectPodcastsById, usePineStore } from '../../store/usePineStore';
import { usePineTheme } from '../../theme/theme';
import {
  Playlist,
  PlaylistSortOrder,
  SmartPlaylistRules,
} from '../../models/types';
import {
  countPlaylistMatches,
  DEFAULT_SMART_RULES,
  nextSmartRulesAgeExpiryMs,
} from '../../engine/playlists/smartPlaylistEngine';
import {
  ActionSheetItem,
  ActionSheetModal,
  GroupedSection,
  SegmentedBar,
  SettingsRow,
  useAppActive,
} from '../../components/DowncastUI';
import { PodcastArtwork } from '../../components/PodcastArtwork';
import { safeDecodeParam } from '../../engine/utils/formatters';
import {
  PLAYLIST_SORT_LABELS,
  playlistSortLabel,
} from '../../engine/playlists/playlistSortOptions';
import { useHorizontalSafeArea } from '../../components/safeLayout';

// Each icon carries a spoken name, so VoiceOver can tell the choices apart.
const ICON_CHOICES: Array<{ name: keyof typeof Ionicons.glyphMap; label: string }> = [
  { name: 'list', label: 'List' },
  { name: 'ellipse', label: 'Dot' },
  { name: 'arrow-down-circle', label: 'Download' },
  { name: 'time', label: 'Clock' },
  { name: 'star', label: 'Star' },
  { name: 'calendar', label: 'Calendar' },
  { name: 'car', label: 'Car' },
  { name: 'headset', label: 'Headphones' },
  { name: 'flash', label: 'Lightning' },
  { name: 'newspaper', label: 'Newspaper' },
  { name: 'videocam', label: 'Video camera' },
  { name: 'fitness', label: 'Fitness' },
];

type PickerKind =
  | null
  | 'playStatus'
  | 'downloadStatus'
  | 'mediaType'
  | 'starred'
  | 'age'
  | 'duration'
  | 'podcastScope'
  | 'sortOrder'
  | 'maxEpisodes';

const LABELS = {
  playStatus: {
    any: 'Any',
    unplayed: 'Unplayed Only',
    in_progress: 'In Progress Only',
    unplayed_or_in_progress: 'Unplayed & In Progress',
    played: 'Played Only',
  },
  downloadStatus: {
    any: 'Any',
    downloaded: 'Downloaded Only',
    not_downloaded: 'Not Downloaded (Streaming)',
  },
  mediaType: {
    any: 'Audio & Video',
    audio: 'Audio Only',
    video: 'Video Only',
  },
  starred: {
    any: 'Any',
    starred: 'Starred Only',
    unstarred: 'Not Starred',
  },
  age: {
    any: 'Any Date',
    '24h': 'Last 24 Hours',
    '7d': 'Last 7 Days',
    '30d': 'Last 30 Days',
    '90d': 'Last 90 Days',
  },
  duration: {
    any: 'Any Length',
    under_15m: 'Under 15 Minutes',
    under_30m: 'Under 30 Minutes',
    under_60m: 'Under 60 Minutes',
    over_60m: 'Over 60 Minutes',
  },
  podcastScope: {
    all: 'All Podcasts',
    include: 'Only Selected Podcasts',
    exclude: 'All Except Selected',
  },
  sortOrder: PLAYLIST_SORT_LABELS,
} as const;

const MAX_AGE_TIMEOUT_MS = 2_147_483_647;

/**
 * Downcast's full Smart Playlist & Manual Playlist Rule Builder
 * with live matching episode count preview.
 */
export default function PlaylistEditorScreen() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  const existingId = id ? safeDecodeParam(id) : undefined;
  const navigation = useNavigation();

  const existing = usePineStore((s) =>
    existingId ? s.playlists.find((p) => p.id === existingId) : undefined
  );
  const allPodcasts = usePineStore((s) => s.podcasts);
  const podcasts = useMemo(() => subscribedShows(allPodcasts), [allPodcasts]);
  const episodes = usePineStore((s) => s.episodes);
  const settings = usePineStore((s) => s.settings);
  const createPlaylist = usePineStore((s) => s.createPlaylist);
  const updatePlaylist = usePineStore((s) => s.updatePlaylist);
  const deletePlaylist = usePineStore((s) => s.deletePlaylist);
  const theme = usePineTheme(settings.theme);
  const sidePadding = useHorizontalSafeArea();
  const appActive = useAppActive();

  const [name, setName] = useState(existing?.name ?? '');
  const [isSmart, setIsSmart] = useState<boolean>(existing ? existing.isSmart : true);
  const [icon, setIcon] = useState<string>(existing?.icon ?? 'list');
  const [sortOrder, setSortOrder] = useState<PlaylistSortOrder>(
    existing?.sortOrder ?? 'priority_then_newest'
  );
  const [continuousPlay, setContinuousPlay] = useState<boolean>(
    existing?.continuousPlay ?? true
  );
  const [rules, setRules] = useState<SmartPlaylistRules>(
    existing?.rules
      ? { ...DEFAULT_SMART_RULES, ...existing.rules }
      : { ...DEFAULT_SMART_RULES }
  );
  const [picker, setPicker] = useState<PickerKind>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  const podcastsById = useMemo(() => selectPodcastsById(allPodcasts), [allPodcasts]);
  const selectedPodcastIdSet = useMemo(() => new Set(rules.podcastIds), [rules.podcastIds]);
  const manualEpisodeIds = existing?.manualEpisodeIds;
  const [ageClockMs, setAgeClockMs] = useState(() => Date.now());

  // Refresh time-dependent preview counts when returning to foreground or enabling an age rule.
  useEffect(() => {
    if (!appActive || !isSmart || rules.age === 'any') return;
    const syncAgeClock = () => setAgeClockMs(Date.now());
    syncAgeClock();
  }, [appActive, isSmart, rules.age]);

  // Schedule a single wake-up at the earliest episode age boundary while an age filter is active.
  useEffect(() => {
    if (!appActive || !isSmart || rules.age === 'any') return;
    const nextExpiry = nextSmartRulesAgeExpiryMs(episodes, { age: rules.age }, ageClockMs);
    if (nextExpiry === null) return;
    const delayMs = Math.min(Math.max(1, nextExpiry - Date.now()), MAX_AGE_TIMEOUT_MS);
    const timer = setTimeout(() => setAgeClockMs(Date.now()), delayMs);
    return () => clearTimeout(timer);
  }, [appActive, isSmart, rules.age, episodes, ageClockMs]);

  // Live preview count of episodes matching current criteria (independent of name/icon/sortOrder/continuousPlay)
  const previewCount = useMemo(
    () =>
      countPlaylistMatches({
        isSmart,
        rules,
        manualEpisodeIds,
        episodes,
        podcastsById,
        nowMs: rules.age === 'any' ? undefined : ageClockMs,
      }),
    [isSmart, rules, manualEpisodeIds, episodes, podcastsById, ageClockMs]
  );

  const handleSave = useCallback(async () => {
    if (savingRef.current) return;
    const cleanName = name.trim();
    if (!cleanName) {
      Alert.alert('Name Required', 'Please enter a name for this playlist.');
      return;
    }
    savingRef.current = true;
    setSaving(true);
    const fields: Omit<Playlist, 'id' | 'manualEpisodeIds' | 'displayOrder' | 'createdAt' | 'updatedAt'> = {
      name: cleanName,
      icon,
      isSmart,
      sortOrder: !isSmart ? sortOrder : sortOrder === 'manual' ? 'newest_first' : sortOrder,
      continuousPlay,
      rules: isSmart ? rules : undefined,
    };
    try {
      if (existing) await updatePlaylist(existing.id, fields);
      else await createPlaylist({ ...fields, manualEpisodeIds: [] });
      // The guard stays set: this screen is closing, and a second back would pop the screen below.
      router.back();
    } catch (err) {
      savingRef.current = false;
      setSaving(false);
      Alert.alert("Couldn't save playlist", err instanceof Error ? err.message : String(err));
    }
  }, [
    name,
    existing,
    updatePlaylist,
    createPlaylist,
    icon,
    isSmart,
    sortOrder,
    continuousPlay,
    rules,
  ]);

  useLayoutEffect(() => {
    navigation.setOptions({
      title: existing ? 'Edit Playlist' : 'New Playlist',
      headerLeft: () => (
        <TouchableOpacity onPress={() => router.back()} style={{ paddingHorizontal: 10 }}>
          <Text chrome style={{ color: theme.colors.textSecondary, fontSize: 16 }}>Cancel</Text>
        </TouchableOpacity>
      ),
      headerRight: () => (
        <TouchableOpacity
          onPress={() => handleSave().catch(() => {})}
          disabled={saving}
          style={{ paddingHorizontal: 10, opacity: saving ? 0.4 : 1 }}
          accessibilityRole="button"
          accessibilityLabel="Save playlist"
          accessibilityState={{ disabled: saving }}
        >
          <Text chrome style={{ color: theme.colors.accent, fontSize: 16, fontWeight: '700' }}>
            Save
          </Text>
        </TouchableOpacity>
      ),
    });
  }, [navigation, existing, handleSave, saving, theme.colors.textSecondary, theme.colors.accent]);

  const togglePodcastId = (podId: string) => {
    setRules((prev) => {
      const exists = prev.podcastIds.includes(podId);
      return {
        ...prev,
        podcastIds: exists
          ? prev.podcastIds.filter((x) => x !== podId)
          : [...prev.podcastIds, podId],
      };
    });
  };

  const getPickerConfig = (): { title: string; items: ActionSheetItem[] } => {
    switch (picker) {
      case 'playStatus':
        return {
          title: 'Play Status Filter',
          items: (
            Object.keys(LABELS.playStatus) as Array<keyof typeof LABELS.playStatus>
          ).map((k) => ({
            label: LABELS.playStatus[k],
            selected: rules.playStatus === k,
            onPress: () => setRules((r) => ({ ...r, playStatus: k })),
          })),
        };
      case 'downloadStatus':
        return {
          title: 'Download Status Filter',
          items: (
            Object.keys(LABELS.downloadStatus) as Array<keyof typeof LABELS.downloadStatus>
          ).map((k) => ({
            label: LABELS.downloadStatus[k],
            selected: rules.downloadStatus === k,
            onPress: () => setRules((r) => ({ ...r, downloadStatus: k })),
          })),
        };
      case 'mediaType':
        return {
          title: 'Media Type Filter',
          items: (
            Object.keys(LABELS.mediaType) as Array<keyof typeof LABELS.mediaType>
          ).map((k) => ({
            label: LABELS.mediaType[k],
            selected: rules.mediaType === k,
            onPress: () => setRules((r) => ({ ...r, mediaType: k })),
          })),
        };
      case 'starred':
        return {
          title: 'Starred Filter',
          items: (
            Object.keys(LABELS.starred) as Array<keyof typeof LABELS.starred>
          ).map((k) => ({
            label: LABELS.starred[k],
            selected: rules.starred === k,
            onPress: () => setRules((r) => ({ ...r, starred: k })),
          })),
        };
      case 'age':
        return {
          title: 'Episode Release Age',
          items: (Object.keys(LABELS.age) as Array<keyof typeof LABELS.age>).map(
            (k) => ({
              label: LABELS.age[k],
              selected: rules.age === k,
              onPress: () => setRules((r) => ({ ...r, age: k })),
            })
          ),
        };
      case 'duration':
        return {
          title: 'Episode Duration Filter',
          items: (
            Object.keys(LABELS.duration) as Array<keyof typeof LABELS.duration>
          ).map((k) => ({
            label: LABELS.duration[k],
            selected: rules.duration === k,
            onPress: () => setRules((r) => ({ ...r, duration: k })),
          })),
        };
      case 'podcastScope':
        return {
          title: 'Podcast Source Scope',
          items: (
            Object.keys(LABELS.podcastScope) as Array<keyof typeof LABELS.podcastScope>
          ).map((k) => ({
            label: LABELS.podcastScope[k],
            selected: rules.podcastScope === k,
            onPress: () => setRules((r) => ({ ...r, podcastScope: k })),
          })),
        };
      case 'sortOrder':
        return {
          title: 'Sort Episodes By',
          items: (Object.keys(LABELS.sortOrder) as PlaylistSortOrder[])
            .filter((k) => !isSmart || k !== 'manual')
            .map((k) => ({
              label: LABELS.sortOrder[k],
              selected: sortOrder === k,
              onPress: () => setSortOrder(k),
            })),
        };
      case 'maxEpisodes':
        return {
          title: 'Episode Limit',
          items: [null, 5, 10, 25, 50, 100].map((lim) => ({
            label: lim === null ? 'Unlimited' : `Up to ${lim} episodes`,
            selected: rules.maxEpisodes === lim,
            onPress: () => setRules((r) => ({ ...r, maxEpisodes: lim })),
          })),
        };
      default:
        return { title: '', items: [] };
    }
  };

  const pickerConfig = getPickerConfig();

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.groupedBackground }}
      contentContainerStyle={[{ paddingBottom: 48 }, sidePadding]}
    >
      {/* Live Preview Banner */}
      <View
        style={[
          styles.previewBanner,
          {
            backgroundColor: theme.colors.accentSubtle,
            borderBottomColor: theme.colors.separator,
          },
        ]}
      >
        <Ionicons name="funnel-outline" size={16} color={theme.colors.accent} />
        <Text style={[styles.previewText, { color: theme.colors.accent }]}>
          Live Preview: {previewCount} matching episode{previewCount === 1 ? '' : 's'}
        </Text>
      </View>

      <GroupedSection title="Playlist Details" theme={theme}>
        <View
          style={[
            styles.nameInputWrap,
            { borderBottomColor: theme.colors.separator },
          ]}
        >
          <TextInput
            value={name}
            onChangeText={setName}
            placeholder="Playlist name (e.g., Morning Commute)"
            placeholderTextColor={theme.colors.textTertiary}
            style={[styles.nameInput, { color: theme.colors.text }]}
          />
        </View>

        {!existing ? (
          <View
            style={[
              styles.typeToggleWrap,
              { borderBottomColor: theme.colors.separator },
            ]}
          >
            <SegmentedBar<'smart' | 'manual'>
              value={isSmart ? 'smart' : 'manual'}
              onChange={(v) => {
                const smart = v === 'smart';
                setIsSmart(smart);
                if (smart && sortOrder === 'manual') {
                  setSortOrder('newest_first');
                }
              }}
              theme={theme}
              options={[
                { value: 'smart', label: 'Smart Playlist (Rules)' },
                { value: 'manual', label: 'Manual Playlist' },
              ]}
            />
          </View>
        ) : null}

        <View style={styles.iconPickerWrap}>
          <Text style={[styles.iconPickerLabel, { color: theme.colors.textSecondary }]}>
            ICON
          </Text>
          <View style={styles.iconGrid}>
            {ICON_CHOICES.map((ic) => {
              const selected = icon === ic.name;
              return (
                <TouchableOpacity
                  key={ic.name}
                  onPress={() => setIcon(ic.name)}
                  accessibilityRole="button"
                  accessibilityLabel={`${ic.label} icon`}
                  accessibilityState={{ selected }}
                  style={[
                    styles.iconChoice,
                    {
                      backgroundColor: selected
                        ? theme.colors.accent
                        : theme.colors.accentSubtle,
                    },
                  ]}
                >
                  <Ionicons
                    name={ic.name}
                    size={18}
                    color={selected ? theme.colors.accentText : theme.colors.accent}
                  />
                </TouchableOpacity>
              );
            })}
          </View>
        </View>
      </GroupedSection>

      {isSmart ? (
        <>
          <GroupedSection
            title="Smart Playlist Criteria"
            footer="All Rules requires an episode to match every active filter. Any Rule matches episodes satisfying at least one filter."
            theme={theme}
          >
            <View
              style={[
                styles.typeToggleWrap,
                { borderBottomColor: theme.colors.separator },
              ]}
            >
              <SegmentedBar<'all' | 'any'>
                value={rules.matchMode}
                onChange={(v) => setRules((r) => ({ ...r, matchMode: v }))}
                theme={theme}
                options={[
                  { value: 'all', label: 'Match ALL Rules (AND)' },
                  { value: 'any', label: 'Match ANY Rule (OR)' },
                ]}
              />
            </View>
            <SettingsRow
              icon="ellipse-outline"
              title="Play Status"
              value={LABELS.playStatus[rules.playStatus]}
              onPress={() => setPicker('playStatus')}
              theme={theme}
            />
            <SettingsRow
              icon="cloud-download-outline"
              title="Download Status"
              value={LABELS.downloadStatus[rules.downloadStatus]}
              onPress={() => setPicker('downloadStatus')}
              theme={theme}
            />
            <SettingsRow
              icon="videocam-outline"
              title="Media Type"
              value={LABELS.mediaType[rules.mediaType]}
              onPress={() => setPicker('mediaType')}
              theme={theme}
            />
            <SettingsRow
              icon="star-outline"
              title="Starred Status"
              value={LABELS.starred[rules.starred]}
              onPress={() => setPicker('starred')}
              theme={theme}
            />
            <SettingsRow
              icon="calendar-outline"
              title="Release Age"
              value={LABELS.age[rules.age]}
              onPress={() => setPicker('age')}
              theme={theme}
            />
            <SettingsRow
              icon="hourglass-outline"
              title="Episode Duration"
              value={LABELS.duration[rules.duration]}
              onPress={() => setPicker('duration')}
              isLast
              theme={theme}
            />
          </GroupedSection>

          <GroupedSection
            title="Podcasts Included / Excluded"
            theme={theme}
          >
            <SettingsRow
              icon="radio-outline"
              title="Podcast Filter"
              value={LABELS.podcastScope[rules.podcastScope]}
              onPress={() => setPicker('podcastScope')}
              isLast={rules.podcastScope === 'all'}
              theme={theme}
            />
            {rules.podcastScope !== 'all' ? (
              podcasts.length === 0 ? (
                <SettingsRow
                  title="No podcasts subscribed yet"
                  subtitle="Subscribe to podcasts in the Add tab to filter by show"
                  isLast
                  theme={theme}
                />
              ) : (
                podcasts.map((pod, idx) => {
                  const checked = selectedPodcastIdSet.has(pod.id);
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
                      title={pod.title}
                      onPress={() => togglePodcastId(pod.id)}
                      showChevron={false}
                      rightElement={
                        <Ionicons
                          name={checked ? 'checkmark-circle' : 'ellipse-outline'}
                          size={21}
                          color={
                            checked ? theme.colors.accent : theme.colors.textTertiary
                          }
                        />
                      }
                      isLast={idx === podcasts.length - 1}
                      theme={theme}
                    />
                  );
                })
              )
            ) : null}
          </GroupedSection>
        </>
      ) : null}

      <GroupedSection title="Sorting & Playback" theme={theme}>
        <SettingsRow
          icon="swap-vertical-outline"
          title="Sort Order"
          value={playlistSortLabel(sortOrder)}
          onPress={() => setPicker('sortOrder')}
          theme={theme}
        />
        {isSmart ? (
          <SettingsRow
            icon="albums-outline"
            title="Episode Limit"
            value={rules.maxEpisodes ? `${rules.maxEpisodes} max` : 'Unlimited'}
            onPress={() => setPicker('maxEpisodes')}
            theme={theme}
          />
        ) : null}
        <SettingsRow
          icon="infinite-outline"
          title="Continuous Playback"
          subtitle="Automatically advance to the next episode in this playlist"
          switchValue={continuousPlay}
          onSwitchChange={setContinuousPlay}
          isLast={!isSmart}
          theme={theme}
        />
        {isSmart ? (
          <SettingsRow
            icon="arrow-down-circle-outline"
            title="Auto-Download Matching"
            subtitle="Automatically download unplayed episodes matching these rules"
            switchValue={rules.autoDownloadMatching}
            onSwitchChange={(v) =>
              setRules((r) => ({ ...r, autoDownloadMatching: v }))
            }
            isLast
            theme={theme}
          />
        ) : null}
      </GroupedSection>

      {existing && !existing.isBuiltIn ? (
        <GroupedSection theme={theme}>
          <SettingsRow
            icon="trash-outline"
            title="Delete Playlist"
            destructive
            showChevron={false}
            onPress={() => {
              Alert.alert('Delete Playlist', `Delete "${existing.name}"?`, [
                { text: 'Cancel', style: 'cancel' },
                {
                  text: 'Delete',
                  style: 'destructive',
                  onPress: async () => {
                    await deletePlaylist(existing.id);
                    // Pop back to the tabs: replace would leave the deleted playlist's screen below.
                    router.dismissTo('/(tabs)/playlists');
                  },
                },
              ]);
            }}
            isLast
            theme={theme}
          />
        </GroupedSection>
      ) : null}

      <ActionSheetModal
        visible={picker !== null}
        title={pickerConfig.title}
        items={pickerConfig.items}
        onClose={() => setPicker(null)}
        theme={theme}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  previewBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  previewText: { fontSize: 13.5, fontWeight: '700' },
  nameInputWrap: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  nameInput: { fontSize: 16, fontWeight: '500' },
  typeToggleWrap: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  iconPickerWrap: {
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  iconPickerLabel: { fontSize: 11.5, fontWeight: '600', marginBottom: 8 },
  iconGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  iconChoice: {
    width: 38,
    height: 38,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
});

import { subscribedShows } from '../../engine/library/hiddenShows';
import React, { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import {
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  View,
} from 'react-native';
import { Text, TextInput } from '../../components/ScaledText';
import { router, useNavigation } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { usePineStore } from '../../store/usePineStore';
import { usePineTheme } from '../../theme/theme';
import { ActionSheetModal, GroupedSection, SettingsRow } from '../../components/DowncastUI';
import { PodcastArtwork } from '../../components/PodcastArtwork';
import { NotesCreditsModal } from '../../components/NotesPaywallModal';
import {
  formatUsd,
  formatUsdFromMicros,
  hasUsableCredits,
  isPodcastExcludedFromNotes,
  usePineNotesStore,
} from '../../engine/notes/notesService';
import { READABLE_COLUMN } from '../../components/layoutMath';
import { useHorizontalSafeArea } from '../../components/safeLayout';

/** What automatic notes cost, and why nothing happens while there are no credits. */
function describeAutoNotes(enabled: boolean, hasCredits: boolean, perHourUsd: number): string {
  if (enabled && !hasCredits) return 'Paused: no credits. Add credits to get notes as you listen.';
  return `Notes for episodes you listen to, about ${formatUsd(perHourUsd)} per hour of audio`;
}

/**
 * Top-level Settings screen for Notes & Transcripts:
 *  - Credits balance & Add Credits modal
 *  - Automatic Notes (opt-in, with its cost per hour), AI-Enhanced Search, Private Feeds
 *  - Per-podcast transcription switches to exclude shows you never want transcribed
 */
export default function NotesSettingsScreen() {
  const navigation = useNavigation();
  const settings = usePineStore((s) => s.settings);
  const allPodcasts = usePineStore((s) => s.podcasts);
  const podcasts = useMemo(() => subscribedShows(allPodcasts), [allPodcasts]);
  const theme = usePineTheme(settings.theme);
  const sidePadding = useHorizontalSafeArea();

  const initialized = usePineNotesStore((s) => s.initialized);
  const wallet = usePineNotesStore((s) => s.wallet);
  const preferences = usePineNotesStore((s) => s.preferences);
  const walletInvalid = usePineNotesStore((s) => s.walletInvalid);
  const archiveEnabled = usePineNotesStore((s) => s.archivePreferences.enabled);
  const initializeNotes = usePineNotesStore((s) => s.initializeNotes);
  const updatePreferences = usePineNotesStore((s) => s.updatePreferences);
  const setPodcastExcluded = usePineNotesStore((s) => s.setPodcastExcluded);

  const [creditsModalVisible, setCreditsModalVisible] = useState(false);
  const [editorSheetVisible, setEditorSheetVisible] = useState(false);
  const [podcastFilter, setPodcastFilter] = useState('');

  useLayoutEffect(() => {
    navigation.setOptions({
      title: 'Notes & Transcripts',
    });
  }, [navigation]);

  useEffect(() => {
    if (!initialized) {
      initializeNotes().catch(() => {});
    }
  }, [initialized, initializeNotes]);

  const hasCredits = hasUsableCredits(wallet);

  const subscribedPodcasts = useMemo(() => {
    return podcasts
      .filter((p) => !p.isImportedMedia && Boolean(p.feedUrl?.trim()))
      .slice()
      .sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
  }, [podcasts]);

  const excludedCount = useMemo(() => {
    return subscribedPodcasts.reduce(
      (count, pod) =>
        count + (isPodcastExcludedFromNotes(pod.feedUrl, preferences.excludedFeedUrls) ? 1 : 0),
      0
    );
  }, [subscribedPodcasts, preferences.excludedFeedUrls]);

  const visiblePodcasts = useMemo(() => {
    const q = podcastFilter.trim().toLowerCase();
    if (!q) return subscribedPodcasts;
    return subscribedPodcasts.filter(
      (p) =>
        p.title.toLowerCase().includes(q) ||
        (p.author?.toLowerCase().includes(q) ?? false)
    );
  }, [subscribedPodcasts, podcastFilter]);

  const handleEnableAllPodcasts = () => {
    updatePreferences({ excludedFeedUrls: [] }).catch(() => {});
  };

  return (
    <View style={[styles.root, { backgroundColor: theme.colors.groupedBackground }, sidePadding]}>
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={[styles.content, READABLE_COLUMN]}
        keyboardShouldPersistTaps="handled"
      >
        {walletInvalid ? (
          <View
            style={[
              styles.warningBanner,
              {
                backgroundColor: theme.colors.warning + '22',
                borderColor: theme.colors.warning,
              },
            ]}
            accessibilityRole="alert"
          >
            <Ionicons name="warning-outline" size={18} color={theme.colors.warning} />
            <Text style={[styles.warningText, { color: theme.colors.text }]}>
              Your recovery key wasn’t recognized. Restore a valid key or remove it.
            </Text>
          </View>
        ) : null}

        {/* CREDITS */}
        <GroupedSection
          title="Credits"
          footer="Your notes and transcripts stay on this device and remain readable even with no credits. Credits are backed up automatically with your device backup. To share your credits across devices, copy your private Recovery Key and paste it on the other device."
          theme={theme}
        >
          <SettingsRow
            icon="flash-outline"
            title={formatUsdFromMicros(wallet.balanceMicros)}
            subtitle={
              hasCredits
                ? 'Pay only for what you use • Credits never expire'
                : 'Add credits to start transcribing'
            }
            onPress={() => setCreditsModalVisible(true)}
            rightElement={
              <View
                style={[
                  styles.addCreditsBtn,
                  { backgroundColor: theme.colors.accent },
                ]}
              >
                <Text
                  chrome
                  style={[
                    styles.addCreditsBtnText,
                    { color: theme.colors.accentText },
                  ]}
                >
                  Add Credits
                </Text>
              </View>
            }
            isLast
            theme={theme}
          />
        </GroupedSection>

        {/* MY NOTES EDITOR */}
        <GroupedSection
          title="My Notes"
          footer="Your own notes are always free, stored on this device, and included when you share or copy Markdown."
          theme={theme}
        >
          <SettingsRow
            icon="create-outline"
            title="Editor"
            value={preferences.editorMode === 'markdown' ? 'Markdown' : 'Rich Text'}
            onPress={() => setEditorSheetVisible(true)}
            showChevron
            isLast
            theme={theme}
          />
        </GroupedSection>

        {/* TRANSCRIPTION & SEARCH */}
        <GroupedSection
          title="Transcription & Search"
          footer="Searching on your device always works offline and is free. AI-Enhanced Search understands what you mean, not just the words you type, when you have credits."
          theme={theme}
        >
          <SettingsRow
            title="Automatic Notes"
            subtitle={describeAutoNotes(
              preferences.autoCaptureListened,
              hasCredits,
              wallet.pricing.estPerHourAudioUsd
            )}
            switchValue={preferences.autoCaptureListened}
            onSwitchChange={(val) => {
              updatePreferences({ autoCaptureListened: val }).catch(() => {});
              // Turning it on without credits would do nothing; offer Add credits right away.
              if (val && !hasCredits) setCreditsModalVisible(true);
            }}
            theme={theme}
          />
          <SettingsRow
            title="AI-Enhanced Search"
            subtitle="Natural-language search across your notes and transcripts"
            switchValue={preferences.aiSearchEnabled}
            onSwitchChange={(val) => {
              updatePreferences({ aiSearchEnabled: val }).catch(() => {});
            }}
            theme={theme}
          />
          <SettingsRow
            title="Skip Private / Authenticated Feeds"
            subtitle="Never send private or password-protected feeds for notes or archiving"
            switchValue={preferences.skipPrivateFeeds}
            onSwitchChange={(val) => {
              updatePreferences({ skipPrivateFeeds: val }).catch(() => {});
            }}
            isLast
            theme={theme}
          />
        </GroupedSection>

        {/* ARCHIVE */}
        <GroupedSection title="Archive" theme={theme}>
          <SettingsRow
            icon="archive-outline"
            title="Archive"
            subtitle="Play and manage your archived episodes"
            value={archiveEnabled ? 'On' : 'Off'}
            onPress={() => router.push('/settings/archive')}
            showChevron
            isLast
            theme={theme}
          />
        </GroupedSection>

        {/* PODCASTS TO TRANSCRIBE */}
        <GroupedSection
          title="Podcasts to Transcribe"
          footer={
            subscribedPodcasts.length > 0
              ? 'Turning off a podcast skips automatic transcription and clears any un-transcribed queued episodes for that show while keeping existing notes.'
              : undefined
          }
          theme={theme}
        >
          <View
            style={[
              styles.podcastsIntroRow,
              {
                borderBottomWidth: StyleSheet.hairlineWidth,
                borderBottomColor: theme.colors.separator,
              },
            ]}
          >
            <View style={{ flex: 1 }}>
              <Text
                style={[
                  styles.podcastsSubtitle,
                  { color: theme.colors.textSecondary },
                ]}
              >
                Turn off any podcast you never want transcribed
              </Text>
              {subscribedPodcasts.length > 0 ? (
                <Text
                  style={[
                    styles.excludedSummary,
                    {
                      color:
                        excludedCount > 0
                          ? theme.colors.accent
                          : theme.colors.textTertiary,
                    },
                  ]}
                >
                  {excludedCount > 0
                    ? `${excludedCount} of ${subscribedPodcasts.length} excluded`
                    : `All ${subscribedPodcasts.length} subscribed podcast${
                        subscribedPodcasts.length === 1 ? '' : 's'
                      } enabled`}
                </Text>
              ) : null}
            </View>
            {excludedCount > 0 ? (
              <TouchableOpacity
                onPress={handleEnableAllPodcasts}
                style={[
                  styles.enableAllBtn,
                  {
                    backgroundColor: theme.colors.accentSubtle,
                    borderColor: theme.colors.border,
                  },
                ]}
                accessibilityRole="button"
                accessibilityLabel="Enable All"
                accessibilityHint="Turns on transcription for every podcast"
              >
                <Text
                  style={[
                    styles.enableAllText,
                    { color: theme.colors.accent },
                  ]}
                >
                  Enable All
                </Text>
              </TouchableOpacity>
            ) : null}
          </View>

          {subscribedPodcasts.length >= 8 ? (
            <View
              style={[
                styles.filterWrap,
                {
                  borderBottomWidth: StyleSheet.hairlineWidth,
                  borderBottomColor: theme.colors.separator,
                },
              ]}
            >
              <Ionicons
                name="search"
                size={15}
                color={theme.colors.textTertiary}
              />
              <TextInput
                value={podcastFilter}
                onChangeText={setPodcastFilter}
                placeholder="Filter podcasts…"
                placeholderTextColor={theme.colors.textTertiary}
                style={[styles.filterInput, { color: theme.colors.text }]}
                autoCorrect={false}
                clearButtonMode="while-editing"
              />
              {podcastFilter.length > 0 ? (
                <TouchableOpacity
                  onPress={() => setPodcastFilter('')}
                  hitSlop={8}
                  accessibilityLabel="Clear podcast filter"
                >
                  <Ionicons
                    name="close-circle"
                    size={16}
                    color={theme.colors.textTertiary}
                  />
                </TouchableOpacity>
              ) : null}
            </View>
          ) : null}

          {subscribedPodcasts.length === 0 ? (
            <View style={styles.emptyPodcastsRow}>
              <Text
                style={[
                  styles.emptyPodcastsText,
                  { color: theme.colors.textSecondary },
                ]}
              >
                No subscribed podcasts yet. Subscribe to a podcast to manage per-show transcription exclusions.
              </Text>
            </View>
          ) : visiblePodcasts.length === 0 ? (
            <View style={styles.emptyPodcastsRow}>
              <Text
                style={[
                  styles.emptyPodcastsText,
                  { color: theme.colors.textSecondary },
                ]}
              >
                No subscribed podcasts match “{podcastFilter.trim()}”.
              </Text>
            </View>
          ) : (
            visiblePodcasts.map((pod, idx) => {
              const isExcluded = isPodcastExcludedFromNotes(
                pod.feedUrl,
                preferences.excludedFeedUrls
              );
              return (
                <SettingsRow
                  key={pod.id}
                  leftElement={
                    <PodcastArtwork
                      uri={pod.artworkUrl}
                      title={pod.title}
                      size={34}
                      radius={7}
                      theme={theme}
                    />
                  }
                  title={pod.title}
                  subtitle={isExcluded ? 'Excluded' : undefined}
                  switchValue={!isExcluded}
                  onSwitchChange={(enabled) => {
                    setPodcastExcluded(pod.feedUrl, !enabled).catch(() => {});
                  }}
                  isLast={idx === visiblePodcasts.length - 1}
                  theme={theme}
                />
              );
            })
          )}
        </GroupedSection>
      </ScrollView>

      <NotesCreditsModal
        visible={creditsModalVisible}
        theme={theme}
        onClose={() => setCreditsModalVisible(false)}
      />

      <ActionSheetModal
        visible={editorSheetVisible}
        title="Default Editor"
        items={[
          {
            label: 'Rich Text',
            subtitle: 'Formatting toolbar for bold, italic, headings, lists, and links',
            icon: 'create-outline',
            selected: preferences.editorMode !== 'markdown',
            onPress: () => {
              updatePreferences({ editorMode: 'rich' }).catch(() => {});
            },
          },
          {
            label: 'Markdown',
            subtitle: 'Plain text Markdown editor',
            icon: 'document-text-outline',
            selected: preferences.editorMode === 'markdown',
            onPress: () => {
              updatePreferences({ editorMode: 'markdown' }).catch(() => {});
            },
          },
        ]}
        onClose={() => setEditorSheetVisible(false)}
        theme={theme}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  scroll: {
    flex: 1,
  },
  content: {
    paddingBottom: 48,
  },
  warningBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginHorizontal: 16,
    marginTop: 16,
    padding: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  warningText: {
    flex: 1,
    fontSize: 13.5,
    lineHeight: 19,
    fontWeight: '600',
  },
  addCreditsBtn: {
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 8,
  },
  addCreditsBtnText: {
    fontSize: 12.5,
    fontWeight: '700',
  },
  podcastsIntroRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 11,
  },
  podcastsSubtitle: {
    fontSize: 13,
    lineHeight: 18,
  },
  excludedSummary: {
    fontSize: 12,
    fontWeight: '600',
    marginTop: 2,
  },
  enableAllBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  enableAllText: {
    fontSize: 12,
    fontWeight: '700',
  },
  filterWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  filterInput: {
    flex: 1,
    fontSize: 14,
    paddingVertical: 2,
  },
  emptyPodcastsRow: {
    paddingHorizontal: 14,
    paddingVertical: 14,
  },
  emptyPodcastsText: {
    fontSize: 13,
    lineHeight: 18,
  },
});

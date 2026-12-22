import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { Text } from '../../../components/ScaledText';
import { router, useIsFocused, useNavigation } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { usePineTheme } from '../../../theme/theme';
import {
  NotesLibraryView,
  NotesWalletState,
  usePineNotesStore,
} from '../../../engine/notes/notesService';
import { encodeShowRouteParam, LibraryShow } from '../../../engine/notes/notesLibrary';
import { hapticSelection } from '../../../engine/utils/haptics';
import { horizontalSafePadding } from '../../../components/layoutMath';
import { ActionSheetModal } from '../../../components/DowncastUI';
import { NotesCreditsModal } from '../../../components/NotesPaywallModal';
import { BackfillPrompt } from '../../../components/notes/BackfillPrompt';
import { CaptureEpisodePicker } from '../../../components/notes/CaptureEpisodePicker';
import { NotesFolderGrid } from '../../../components/notes/NotesFolderGrid';
import { NotesHeader } from '../../../components/notes/NotesHeader';
import { NotesSearchResults } from '../../../components/notes/NotesSearchResults';
import { NotesTree } from '../../../components/notes/NotesTree';
import { useNoteActions } from '../../../components/notes/useNoteActions';
import { useNotesLibrary } from '../../../components/notes/useNotesLibrary';
import { useNotesSearch } from '../../../components/notes/useNotesSearch';

/**
 * Notes Library root screen: artwork Folders grid (default) and expandable Tree view,
 * backed by one shared model (`useNotesLibrary`).
 */
export default function NotesLibraryScreen() {
  const navigation = useNavigation();
  const isFocused = useIsFocused();
  const insets = useSafeAreaInsets();
  const theme = usePineTheme();

  const { initialized, notes, personalNotes, shows, counts, podcastsById } =
    useNotesLibrary(isFocused);
  const wallet = usePineNotesStore((s) => s.wallet);
  const preferences = usePineNotesStore((s) => s.preferences);
  const isPollingJobs = usePineNotesStore((s) => s.isPollingJobs);
  const initializeNotes = usePineNotesStore((s) => s.initializeNotes);
  const refreshWalletBalance = usePineNotesStore((s) => s.refreshWalletBalance);
  const pollPendingJobs = usePineNotesStore((s) => s.pollPendingJobs);
  const updatePreferences = usePineNotesStore((s) => s.updatePreferences);

  const [refreshing, setRefreshing] = useState(false);
  const [openTreeKeys, setOpenTreeKeys] = useState<Set<string>>(() => new Set());
  const [capturePickerVisible, setCapturePickerVisible] = useState(false);
  const [creditsModalVisible, setCreditsModalVisible] = useState(false);
  const [creditsSuggestedUsd, setCreditsSuggestedUsd] = useState<number | undefined>(undefined);
  const [backfillVisible, setBackfillVisible] = useState(false);
  const [settingsMenuVisible, setSettingsMenuVisible] = useState(false);

  const backfillAfterCreditsRef = useRef(false);
  const creditsOpenRef = useRef(false);
  const creditsOnScreenRef = useRef(false);
  useEffect(() => {
    creditsOpenRef.current = creditsModalVisible;
    if (creditsModalVisible) creditsOnScreenRef.current = true;
  }, [creditsModalVisible]);

  useEffect(() => {
    if (!initialized) {
      initializeNotes().catch(() => {});
    }
  }, [initialized, initializeNotes]);

  const openCredits = useCallback((suggestedUsd?: number) => {
    setCreditsSuggestedUsd(suggestedUsd);
    setCreditsModalVisible(true);
  }, []);

  const closeCredits = useCallback(() => {
    creditsOpenRef.current = false;
    setCreditsModalVisible(false);
  }, []);

  const handleTopupCompleted = useCallback((updatedWallet: NotesWalletState) => {
    const hasQueued = usePineNotesStore
      .getState()
      .notes.some((n) => n.status === 'pending_backfill');
    const wantsPrompt = updatedWallet.balanceMicros > 0 && hasQueued;
    if (wantsPrompt && !creditsOnScreenRef.current) setBackfillVisible(true);
    else backfillAfterCreditsRef.current = wantsPrompt;
  }, []);

  const handleCreditsDismissed = useCallback(() => {
    if (creditsOpenRef.current) return;
    creditsOnScreenRef.current = false;
    if (!backfillAfterCreditsRef.current) return;
    backfillAfterCreditsRef.current = false;
    setBackfillVisible(true);
  }, []);

  const actions = useNoteActions(openCredits);
  const search = useNotesSearch(notes, isFocused);
  const libraryView: NotesLibraryView = preferences.libraryView ?? 'folders';
  const exportableCount = useMemo(() => {
    const readyKeys = new Set(
      notes.filter((n) => n.status === 'ready').map((n) => n.episodeKey)
    );
    let standalonePersonalCount = 0;
    for (const p of Object.values(personalNotes)) {
      if (p.markdown.trim() && !readyKeys.has(p.episodeKey)) {
        standalonePersonalCount += 1;
      }
    }
    return counts.ready + standalonePersonalCount;
  }, [notes, personalNotes, counts.ready]);

  const setLibraryView = useCallback(
    (next: NotesLibraryView) => {
      if (next === libraryView) return;
      hapticSelection();
      updatePreferences({ libraryView: next }).catch(() => {});
    },
    [libraryView, updatePreferences]
  );

  const toggleTreeShow = useCallback((showKey: string) => {
    hapticSelection();
    setOpenTreeKeys((prev) => {
      const next = new Set(prev);
      if (next.has(showKey)) next.delete(showKey);
      else next.add(showKey);
      return next;
    });
  }, []);

  const handleOpenShow = useCallback((show: LibraryShow) => {
    router.push(`/(tabs)/notes/show/${encodeShowRouteParam(show.key)}`);
  }, []);

  const handlePullRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        refreshWalletBalance().catch(() => {}),
        pollPendingJobs().catch(() => {}),
      ]);
    } finally {
      setRefreshing(false);
    }
  }, [refreshWalletBalance, pollPendingJobs]);

  useLayoutEffect(() => {
    navigation.setOptions({
      title: 'Notes',
      headerLeft: () => (
        <TouchableOpacity
          hitSlop={6}
          onPress={() => setCapturePickerVisible(true)}
          style={styles.headerBtnLeft}
          accessibilityRole="button"
          accessibilityLabel="Capture episode notes"
        >
          <Ionicons name="add-circle-outline" size={22} color={theme.colors.accent} />
        </TouchableOpacity>
      ),
      headerRight: () => (
        <View style={styles.headerRightRow}>
          <View
            style={[
              styles.viewSwitch,
              {
                backgroundColor: theme.colors.surfaceHighlight,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <TouchableOpacity
              hitSlop={6}
              onPress={() => setLibraryView('folders')}
              accessibilityRole="button"
              accessibilityLabel="Folders view"
              accessibilityState={{ selected: libraryView === 'folders' }}
              style={[
                styles.viewSwitchBtn,
                libraryView === 'folders' && { backgroundColor: theme.colors.surface },
              ]}
            >
              <Ionicons
                name="grid-outline"
                size={16}
                color={
                  libraryView === 'folders' ? theme.colors.accent : theme.colors.textSecondary
                }
              />
            </TouchableOpacity>
            <TouchableOpacity
              hitSlop={6}
              onPress={() => setLibraryView('tree')}
              accessibilityRole="button"
              accessibilityLabel="Tree view"
              accessibilityState={{ selected: libraryView === 'tree' }}
              style={[
                styles.viewSwitchBtn,
                libraryView === 'tree' && { backgroundColor: theme.colors.surface },
              ]}
            >
              <Ionicons
                name="list-outline"
                size={17}
                color={libraryView === 'tree' ? theme.colors.accent : theme.colors.textSecondary}
              />
            </TouchableOpacity>
          </View>
          <TouchableOpacity
            hitSlop={6}
            onPress={() => setSettingsMenuVisible(true)}
            style={styles.headerSettingsBtn}
            accessibilityRole="button"
            accessibilityLabel="Notes menu"
          >
            <Ionicons name="settings-outline" size={20} color={theme.colors.accent} />
          </TouchableOpacity>
        </View>
      ),
    });
  }, [navigation, theme, libraryView, setLibraryView]);

  const headerElement = (
    <NotesHeader
      query={search.query}
      isSearching={search.isSearching}
      isAiSearching={search.isAiSearching}
      aiSearchEnabled={preferences.aiSearchEnabled}
      wallet={wallet}
      isPollingJobs={isPollingJobs}
      counts={counts}
      canExportAll={exportableCount > 0}
      exportingAll={actions.exportingAll}
      searchHitCount={search.activeSearchHits.length}
      searchModeLabel={
        search.activeHybridResult?.mode === 'ai_enhanced'
          ? 'AI reranked'
          : 'Instant on-device search'
      }
      theme={theme}
      onQueryChange={search.handleQueryEdit}
      onVoiceTranscript={search.handleVoiceTranscript}
      onToggleAiSearch={(next) => {
        updatePreferences({ aiSearchEnabled: next }).catch(() => {});
      }}
      onOpenCredits={() => openCredits(undefined)}
      onOpenProcessing={() => router.push('/(tabs)/notes/processing')}
      onExportAll={() => {
        actions.exportAllMarkdown(notes, exportableCount).catch(() => {});
      }}
    />
  );

  const emptyElement = (
    <View style={styles.emptyWrap}>
      <Ionicons name="folder-open-outline" size={38} color={theme.colors.textTertiary} />
      <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>No Notes Yet</Text>
      <Text style={[styles.emptySub, { color: theme.colors.textSecondary }]}>
        Capture any episode to build a searchable library of summaries, quotes, transcripts,
        and Markdown (.md) files kept on your device.
      </Text>
      <TouchableOpacity
        onPress={() => setCapturePickerVisible(true)}
        accessibilityRole="button"
        accessibilityLabel="Capture episode"
        style={[styles.emptyBtn, { backgroundColor: theme.colors.accent }]}
      >
        <Ionicons name="add" size={18} color={theme.colors.accentText} />
        <Text chrome style={[styles.emptyBtnText, { color: theme.colors.accentText }]}>
          Capture Episode
        </Text>
      </TouchableOpacity>
    </View>
  );

  return (
    <View
      style={[
        styles.root,
        { backgroundColor: theme.colors.groupedBackground },
        horizontalSafePadding(insets),
      ]}
    >
      {/* Kept outside the swappable list so typing never unmounts the focused search input. */}
      {headerElement}

      {search.isSearching ? (
        <NotesSearchResults
          hits={search.activeSearchHits}
          hybridResult={search.activeHybridResult}
          allTopics={search.activeAllTopics}
          exportingClipKey={actions.exportingClipKey}
          theme={theme}
          onPlayOrRedownload={actions.playOrRedownload}
          onPlayClip={actions.playClip}
          onShareClipMp3={actions.shareClipMp3}
          onShareClipLink={actions.shareClipLink}
        />
      ) : libraryView === 'tree' ? (
        <NotesTree
          shows={shows}
          openKeys={openTreeKeys}
          theme={theme}
          refreshing={refreshing}
          onRefresh={() => {
            handlePullRefresh().catch(() => {});
          }}
          onToggleShow={toggleTreeShow}
          onOpenDocument={actions.openDocument}
          onShareDocument={actions.shareDocumentMarkdown}
          onDeleteDocument={(d) => actions.confirmDeleteDocument(d)}
          onRetryNote={actions.retryFailedNote}
          ListEmptyComponent={emptyElement}
        />
      ) : (
        <NotesFolderGrid
          shows={shows}
          theme={theme}
          refreshing={refreshing}
          onRefresh={() => {
            handlePullRefresh().catch(() => {});
          }}
          onOpenShow={handleOpenShow}
          ListEmptyComponent={emptyElement}
        />
      )}

      <NotesCreditsModal
        visible={creditsModalVisible}
        theme={theme}
        suggestedUsd={creditsSuggestedUsd}
        onClose={closeCredits}
        onTopupCompleted={handleTopupCompleted}
        onDismissed={handleCreditsDismissed}
      />

      <BackfillPrompt
        visible={backfillVisible}
        pendingCount={counts.pendingBackfill}
        theme={theme}
        onClose={() => setBackfillVisible(false)}
        onOpenCredits={openCredits}
      />

      <CaptureEpisodePicker
        visible={capturePickerVisible}
        podcastsById={podcastsById}
        theme={theme}
        onClose={() => setCapturePickerVisible(false)}
        onNeedCredits={() => openCredits(undefined)}
      />

      <ActionSheetModal
        visible={settingsMenuVisible}
        title="Notes"
        items={[
          {
            label: 'Credits & Spending',
            icon: 'wallet-outline',
            onPress: () => router.push('/credits'),
          },
          {
            label: 'Notes & Transcripts Settings',
            icon: 'settings-outline',
            onPress: () => router.push('/settings/notes'),
          },
        ]}
        onClose={() => setSettingsMenuVisible(false)}
        theme={theme}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  headerBtnLeft: {
    minWidth: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerRightRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginRight: 2,
  },
  viewSwitch: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 8,
    padding: 2,
    borderWidth: StyleSheet.hairlineWidth,
  },
  viewSwitchBtn: {
    minWidth: 36,
    minHeight: 34,
    borderRadius: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerSettingsBtn: {
    minWidth: 40,
    minHeight: 40,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emptyWrap: {
    alignItems: 'center',
    paddingVertical: 48,
    paddingHorizontal: 28,
    gap: 10,
  },
  emptyTitle: { fontSize: 18, fontWeight: '700' },
  emptySub: { fontSize: 14, textAlign: 'center', lineHeight: 20 },
  emptyBtn: {
    marginTop: 6,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 16,
    paddingVertical: 11,
    borderRadius: 10,
  },
  emptyBtnText: { fontSize: 14, fontWeight: '700' },
});

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SectionList, StyleSheet, TouchableOpacity, View } from 'react-native';
import { Text } from '../../../components/ScaledText';
import { Ionicons } from '@expo/vector-icons';
import { useIsFocused } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { usePineStore } from '../../../store/usePineStore';
import { usePineTheme } from '../../../theme/theme';
import { EpisodeNote, NotesWalletState } from '../../../engine/notes/notesModel';
import { usePineNotesStore } from '../../../engine/notes/notesService';
import { horizontalSafePadding, READABLE_COLUMN } from '../../../components/layoutMath';
import { NotesCreditsModal } from '../../../components/NotesPaywallModal';
import { closeAllOpenSwipeRows } from '../../../components/SwipeToDeleteRow';
import { BackfillPrompt } from '../../../components/notes/BackfillPrompt';
import { NoteDocumentRow } from '../../../components/notes/NoteDocumentRow';
import { useNoteActions } from '../../../components/notes/useNoteActions';
import { useNotesLibrary } from '../../../components/notes/useNotesLibrary';

interface ProcessingSection {
  key: 'active' | 'waiting' | 'failed';
  title: string;
  data: EpisodeNote[];
}

/** Shows all notes that are transcribing, queued, waiting for credits, or failed. */
export default function NotesProcessingScreen() {
  const isFocused = useIsFocused();
  const insets = useSafeAreaInsets();
  const settings = usePineStore((s) => s.settings);
  const theme = usePineTheme(settings.theme);

  const { notes, counts } = useNotesLibrary(isFocused);
  const [creditsVisible, setCreditsVisible] = useState(false);
  const [creditsSuggestedUsd, setCreditsSuggestedUsd] = useState<number | undefined>(undefined);
  const [backfillVisible, setBackfillVisible] = useState(false);

  const backfillAfterCreditsRef = useRef(false);
  const creditsOpenRef = useRef(false);
  const creditsOnScreenRef = useRef(false);
  useEffect(() => {
    creditsOpenRef.current = creditsVisible;
    if (creditsVisible) creditsOnScreenRef.current = true;
  }, [creditsVisible]);

  const openCredits = useCallback((suggestedUsd?: number) => {
    setCreditsSuggestedUsd(suggestedUsd);
    setCreditsVisible(true);
  }, []);

  const closeCredits = useCallback(() => {
    creditsOpenRef.current = false;
    setCreditsVisible(false);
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

  const sections = useMemo<ProcessingSection[]>(() => {
    const active = notes.filter((n) => n.status === 'processing' || n.status === 'queued');
    const waiting = notes.filter((n) => n.status === 'pending_backfill');
    const failed = notes.filter((n) => n.status === 'failed');
    const out: ProcessingSection[] = [];
    if (active.length > 0) {
      out.push({ key: 'active', title: `In Progress (${active.length})`, data: active });
    }
    if (waiting.length > 0) {
      out.push({ key: 'waiting', title: `Waiting for Credits (${waiting.length})`, data: waiting });
    }
    if (failed.length > 0) {
      out.push({ key: 'failed', title: `Failed (${failed.length})`, data: failed });
    }
    return out;
  }, [notes]);

  return (
    <View
      style={[
        styles.root,
        { backgroundColor: theme.colors.groupedBackground },
        horizontalSafePadding(insets),
      ]}
    >
      <SectionList
        sections={sections}
        keyExtractor={(item) => `${item.status}:${item.episodeKey}`}
        stickySectionHeadersEnabled={false}
        onScrollBeginDrag={closeAllOpenSwipeRows}
        contentContainerStyle={[styles.content, READABLE_COLUMN]}
        ListHeaderComponent={
          counts.pendingBackfill > 0 ? (
            <View style={styles.bannerWrap}>
              <TouchableOpacity
                activeOpacity={0.8}
                onPress={() => setBackfillVisible(true)}
                accessibilityRole="button"
                accessibilityLabel={`Review ${counts.pendingBackfill} queued episodes waiting for credits`}
                style={[
                  styles.backfillBtn,
                  { backgroundColor: theme.colors.accent },
                ]}
              >
                <Ionicons name="sparkles-outline" size={16} color={theme.colors.accentText} />
                <Text style={[styles.backfillText, { color: theme.colors.accentText }]}>
                  Review &amp; Process {counts.pendingBackfill} Waiting Episode
                  {counts.pendingBackfill === 1 ? '' : 's'}
                </Text>
              </TouchableOpacity>
            </View>
          ) : undefined
        }
        ListEmptyComponent={
          <View style={styles.empty}>
            <Ionicons name="checkmark-circle-outline" size={34} color={theme.colors.textTertiary} />
            <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>All Caught Up</Text>
            <Text style={[styles.emptySub, { color: theme.colors.textSecondary }]}>
              No notes are processing, waiting for credits, or failed.
            </Text>
          </View>
        }
        renderSectionHeader={({ section }) => (
          <View style={styles.sectionHeader}>
            <Text style={[styles.sectionTitle, { color: theme.colors.textSecondary }]}>
              {section.title}
            </Text>
          </View>
        )}
        renderItem={({ item }) => (
          <NoteDocumentRow
            note={item}
            theme={theme}
            onOpen={actions.openDocument}
            onShare={actions.shareDocumentMarkdown}
            onDelete={(d) => actions.confirmDeleteDocument(d)}
            onRetry={actions.retryFailedNote}
          />
        )}
      />

      <BackfillPrompt
        visible={backfillVisible}
        pendingCount={counts.pendingBackfill}
        theme={theme}
        onClose={() => setBackfillVisible(false)}
        onOpenCredits={openCredits}
      />

      <NotesCreditsModal
        visible={creditsVisible}
        theme={theme}
        suggestedUsd={creditsSuggestedUsd}
        onClose={closeCredits}
        onTopupCompleted={handleTopupCompleted}
        onDismissed={handleCreditsDismissed}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { paddingBottom: 40 },
  bannerWrap: { padding: 14 },
  backfillBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    minHeight: 44,
    paddingHorizontal: 14,
    borderRadius: 10,
  },
  backfillText: { fontSize: 14, fontWeight: '700' },
  sectionHeader: {
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 6,
  },
  sectionTitle: {
    fontSize: 13,
    fontWeight: '600',
    textTransform: 'uppercase',
  },
  empty: {
    alignItems: 'center',
    paddingVertical: 56,
    paddingHorizontal: 24,
    gap: 8,
  },
  emptyTitle: { fontSize: 17, fontWeight: '700' },
  emptySub: { fontSize: 14, textAlign: 'center', lineHeight: 20 },
});

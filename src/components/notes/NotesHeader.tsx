import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import { Text, TextInput } from '../ScaledText';
import { useContentAppFactor } from '../../theme/textSizeContext';
import { Ionicons } from '@expo/vector-icons';
import {
  describeAiSearchPill,
  NotesStatusCounts,
} from '../../engine/notes/notesListModel';
import {
  formatUsdFromMicros,
  hasUsableCredits,
  NotesWalletState,
} from '../../engine/notes/notesModel';
import { shouldShowCreditsBar } from '../../engine/notes/creditsDisplay';
import { hapticSelection } from '../../engine/utils/haptics';
import { PINE_TYPOGRAPHY, PineTheme } from '../../theme/theme';
import { VoiceSearchButton } from '../VoiceSearchButton';

export interface NotesHeaderProps {
  query: string;
  isSearching: boolean;
  isAiSearching: boolean;
  aiSearchEnabled: boolean;
  wallet: NotesWalletState;
  isPollingJobs: boolean;
  counts: NotesStatusCounts;
  canExportAll?: boolean;
  exportingAll: boolean;
  searchHitCount: number;
  searchModeLabel?: string;
  theme: PineTheme;
  onQueryChange: (text: string) => void;
  onVoiceTranscript: (text: string, isFinal: boolean) => void;
  onToggleAiSearch: (next: boolean) => void;
  onOpenCredits: () => void;
  onOpenProcessing: () => void;
  onExportAll: () => void;
}

function buildProcessingSummary(counts: NotesStatusCounts): string {
  const parts: string[] = [];
  const activeCount = Math.max(0, counts.processing - counts.pendingBackfill);
  if (activeCount > 0) parts.push(`${activeCount} processing`);
  if (counts.pendingBackfill > 0) parts.push(`${counts.pendingBackfill} waiting for credits`);
  if (counts.failed > 0) parts.push(`${counts.failed} failed`);
  return parts.join(' · ');
}

/** Shared top controls above Folders, Tree, and Search results: search, processing row, credits, and export. */
export function NotesHeader({
  query,
  isSearching,
  isAiSearching,
  aiSearchEnabled,
  wallet,
  isPollingJobs,
  counts,
  canExportAll,
  exportingAll,
  searchHitCount,
  searchModeLabel,
  theme,
  onQueryChange,
  onVoiceTranscript,
  onToggleAiSearch,
  onOpenCredits,
  onOpenProcessing,
  onExportAll,
}: NotesHeaderProps) {
  const hasCredits = hasUsableCredits(wallet);
  const showCreditsStrip = shouldShowCreditsBar(wallet.creditKey ? wallet.balanceMicros : null);
  const aiPill = describeAiSearchPill(aiSearchEnabled, hasCredits);
  const attentionCount = counts.processing + counts.failed;
  const processingSummary = buildProcessingSummary(counts);
  const showExportAll = canExportAll ?? counts.ready > 0;
  const showProcessing = !isSearching && attentionCount > 0;
  const hasDetails = showProcessing || showCreditsStrip || isSearching || showExportAll;
  // Large text can make the rows below the search bar tall: they scroll in their own region,
  // so the library under this header always keeps most of the screen.
  const { height: windowHeight } = useWindowDimensions();
  // Only while Text Size raises this text: at 100% the header is laid out as before.
  const raised = useContentAppFactor() > 1;

  return (
    <View style={styles.stack}>
      {/* Search Bar + Voice + AI Toggle */}
      <View
        style={[
          styles.searchBar,
          {
            backgroundColor: theme.colors.surface,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <Ionicons name="search" size={18} color={theme.colors.textSecondary} />
        <TextInput
          value={query}
          onChangeText={onQueryChange}
          placeholder="Search notes, topics, dates…"
          placeholderTextColor={theme.colors.textTertiary}
          accessibilityLabel="Search notes"
          returnKeyType="search"
          autoCorrect={false}
          style={[
            styles.searchInput,
            raised && styles.searchInputRaised,
            { color: theme.colors.text },
          ]}
        />
        {isAiSearching ? (
          <ActivityIndicator size="small" color={theme.colors.accent} />
        ) : query.length > 0 ? (
          <TouchableOpacity
            onPress={() => onQueryChange('')}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Clear search"
          >
            <Ionicons name="close-circle" size={18} color={theme.colors.textTertiary} />
          </TouchableOpacity>
        ) : null}

        <VoiceSearchButton onTranscript={onVoiceTranscript} size={30} />

        <TouchableOpacity
          hitSlop={8}
          onPress={() => {
            onToggleAiSearch(!aiSearchEnabled);
            hapticSelection();
          }}
          style={[
            styles.aiTogglePill,
            {
              backgroundColor:
                aiPill.state === 'on'
                  ? theme.colors.accentSubtle
                  : theme.colors.surfaceElevated,
              borderColor:
                aiPill.state === 'on'
                  ? theme.colors.accent
                  : aiPill.state === 'needs_credits'
                    ? theme.colors.warning
                    : theme.colors.border,
            },
          ]}
          accessibilityRole="switch"
          accessibilityState={{ checked: aiSearchEnabled }}
          accessibilityLabel={aiPill.accessibilityLabel}
        >
          <Text
            chrome
            numberOfLines={1}
            style={[
              styles.aiToggleText,
              {
                color:
                  aiPill.state === 'on'
                    ? theme.colors.accent
                    : aiPill.state === 'needs_credits'
                      ? theme.colors.warning
                      : theme.colors.textSecondary,
              },
            ]}
          >
            {aiPill.label}
          </Text>
        </TouchableOpacity>
      </View>

      {hasDetails ? (
        <ScrollView
          style={raised ? { maxHeight: windowHeight * DETAILS_MAX_HEIGHT_FRACTION } : undefined}
          scrollEnabled={raised}
          contentContainerStyle={styles.details}
          keyboardShouldPersistTaps="handled"
          bounces={false}
        >
          {/* Processing / Failed summary row (replaces old status filter chips) */}
          {showProcessing ? (
            <TouchableOpacity
              activeOpacity={0.75}
              onPress={onOpenProcessing}
              accessibilityRole="button"
              accessibilityLabel={`${processingSummary}. Open processing list`}
              style={[
                styles.bannerRow,
                {
                  backgroundColor: theme.colors.surface,
                  borderColor: counts.failed > 0 ? theme.colors.destructive : theme.colors.warning,
                },
              ]}
            >
              <Ionicons
                name={counts.failed > 0 ? 'alert-circle-outline' : 'hourglass-outline'}
                size={16}
                color={counts.failed > 0 ? theme.colors.destructive : theme.colors.warning}
              />
              <Text style={[styles.bannerText, PINE_TYPOGRAPHY.tabular, { color: theme.colors.text }]}>
                {processingSummary}
              </Text>
              <Ionicons name="chevron-forward" size={16} color={theme.colors.textSecondary} />
            </TouchableOpacity>
          ) : null}

          {/* Credits strip (shown only when balance is low or wallet is empty) */}
          {showCreditsStrip ? (
            <TouchableOpacity
              activeOpacity={0.8}
              onPress={onOpenCredits}
              accessibilityRole="button"
              accessibilityLabel={
                hasCredits
                  ? `${formatUsdFromMicros(wallet.balanceMicros)} credits remaining. Add credits`
                  : 'Add credits'
              }
              style={[
                styles.creditStrip,
                {
                  backgroundColor: hasCredits ? theme.colors.surfaceElevated : theme.colors.surface,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Text
                numberOfLines={1}
                style={[
                  styles.creditNotice,
                  PINE_TYPOGRAPHY.tabular,
                  {
                    color: hasCredits ? theme.colors.text : theme.colors.textSecondary,
                    fontWeight: hasCredits ? '600' : '500',
                  },
                ]}
              >
                {hasCredits
                  ? `${formatUsdFromMicros(wallet.balanceMicros)} credits remaining${
                      isPollingJobs ? ' · Syncing…' : ''
                    }`
                  : 'Add credits to start transcribing'}
              </Text>
              <View style={[styles.creditCta, { backgroundColor: theme.colors.accent }]}>
                <Text chrome style={[styles.creditCtaText, { color: theme.colors.accentText }]}>
                  Add Credits
                </Text>
              </View>
            </TouchableOpacity>
          ) : null}

          {/* Export all (.md) or search hit count */}
          {isSearching ? (
            <View style={styles.metaRow}>
              <Text style={[styles.metaText, PINE_TYPOGRAPHY.tabular, { color: theme.colors.textSecondary }]}>
                {searchHitCount} matching note{searchHitCount === 1 ? '' : 's'}
                {searchModeLabel ? ` · ${searchModeLabel}` : ''}
              </Text>
            </View>
          ) : showExportAll ? (
            <View style={styles.exportRow}>
              <TouchableOpacity
                hitSlop={6}
                onPress={onExportAll}
                disabled={exportingAll}
                accessibilityRole="button"
                accessibilityLabel="Export all notes as Markdown"
                accessibilityState={{ disabled: exportingAll, busy: exportingAll }}
                style={[
                  styles.exportBtn,
                  {
                    backgroundColor: theme.colors.surface,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                {exportingAll ? (
                  <ActivityIndicator size="small" color={theme.colors.accent} />
                ) : (
                  <Ionicons name="download-outline" size={15} color={theme.colors.accent} />
                )}
                <Text chrome style={[styles.exportBtnText, { color: theme.colors.text }]}>
                  Export All (.md)
                </Text>
              </TouchableOpacity>
            </View>
          ) : null}
        </ScrollView>
      ) : null}
    </View>
  );
}

/** The search field never gets narrower than this; the AI pill wraps first. */
const SEARCH_INPUT_MIN_WIDTH = 100;
/** The rows below the search bar take at most this share of the window, then scroll. */
const DETAILS_MAX_HEIGHT_FRACTION = 0.3;

const styles = StyleSheet.create({
  stack: {
    paddingHorizontal: 14,
    paddingTop: 10,
    paddingBottom: 8,
    gap: 10,
  },
  details: {
    gap: 10,
  },
  // Wraps: at large text the AI pill moves to a second line before the field gets too narrow.
  searchBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    minHeight: 42,
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
  },
  searchInput: {
    flex: 1,
    fontSize: 15,
    paddingVertical: 8,
  },
  searchInputRaised: {
    minWidth: SEARCH_INPUT_MIN_WIDTH,
  },
  aiTogglePill: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
    borderWidth: 1,
  },
  aiToggleText: {
    fontSize: 11,
    fontWeight: '700',
  },
  bannerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
  },
  bannerText: {
    flex: 1,
    fontSize: 14,
    fontWeight: '600',
  },
  creditStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  creditNotice: {
    flex: 1,
    fontSize: 13,
  },
  creditCta: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
  },
  creditCtaText: {
    fontSize: 12,
    fontWeight: '700',
  },
  exportRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
  },
  exportBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 36,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
  },
  exportBtnText: {
    fontSize: 13,
    fontWeight: '600',
  },
  metaRow: { paddingHorizontal: 2 },
  metaText: { fontSize: 12, fontWeight: '500' },
});

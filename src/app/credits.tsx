import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  RefreshControl,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  View,
} from 'react-native';
import { Text } from '../components/ScaledText';
import { Ionicons } from '@expo/vector-icons';
import { router, useFocusEffect } from 'expo-router';
import { usePineStore } from '../store/usePineStore';
import { PINE_TYPOGRAPHY, usePineTheme } from '../theme/theme';
import { GroupedSection, SettingsRow } from '../components/DowncastUI';
import { NotesCreditsModal } from '../components/NotesPaywallModal';
import { useReadableContentStyle } from '../components/safeLayout';
import {
  appStoreCredits,
  formatArchiveMonthlyCost,
  formatArchiveSize,
  formatUsdFromMicros,
  hasUsableCredits,
  usePineNotesStore,
} from '../engine/notes/notesService';
import { NotesStorage } from '../engine/notes/notesStorage';
import {
  CreditTopupRecord,
  ExtraSpendingCharge,
  formatMonthHeading,
  spendingByMonth,
  topupMethodLabel,
} from '../engine/notes/spending';
import { hapticSelection } from '../engine/utils/haptics';

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

function formatShortDate(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

function estimateArchiveNextRenewalLabel(
  archivedAtValues: readonly number[],
  earliestGraceUntilMs: number | null
): string {
  if (earliestGraceUntilMs && Number.isFinite(earliestGraceUntilMs)) {
    return `Grace until ${formatShortDate(earliestGraceUntilMs)}`;
  }
  const oldest = archivedAtValues
    .filter((v) => Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b)[0];
  if (!oldest) return 'Billed monthly';
  const now = Date.now();
  if (oldest >= now) return formatShortDate(oldest + THIRTY_DAYS_MS);
  const cycles = Math.floor((now - oldest) / THIRTY_DAYS_MS) + 1;
  return formatShortDate(oldest + cycles * THIRTY_DAYS_MS);
}

/**
 * Credits & Spending screen:
 *  1. Current balance & Add Credits (App Store on iOS, Google Play on Play installs, Lightning where available)
 *  2. Notes spending by calendar month (tap a month to inspect episodes)
 *  3. Archive plan summary (hidden when there is no Archive plan)
 *  4. Top-ups history from 1.0.1 onward
 */
export default function CreditsSpendingScreen() {
  const settings = usePineStore((s) => s.settings);
  const theme = usePineTheme(settings.theme);
  const readableContent = useReadableContentStyle();

  const initialized = usePineNotesStore((s) => s.initialized);
  const wallet = usePineNotesStore((s) => s.wallet);
  const notes = usePineNotesStore((s) => s.notes);
  const archiveEnabled = usePineNotesStore((s) => s.archivePreferences.enabled);
  const archivedEpisodes = usePineNotesStore((s) => s.archivedEpisodes);
  const archiveTotalBytes = usePineNotesStore((s) => s.archiveTotalBytes);
  const archiveMonthlyCostMicros = usePineNotesStore((s) => s.archiveMonthlyCostMicros);
  const archiveEarliestGraceUntilMs = usePineNotesStore((s) => s.archiveEarliestGraceUntilMs);
  const initializeNotes = usePineNotesStore((s) => s.initializeNotes);
  const refreshWalletBalance = usePineNotesStore((s) => s.refreshWalletBalance);
  const refreshArchiveList = usePineNotesStore((s) => s.refreshArchiveList);

  const [creditsModalVisible, setCreditsModalVisible] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [openMonths, setOpenMonths] = useState<Set<string>>(() => new Set());
  const [topups, setTopups] = useState<CreditTopupRecord[]>([]);
  const [extraCharges, setExtraCharges] = useState<ExtraSpendingCharge[]>([]);

  const reloadLocalHistory = useCallback(async () => {
    const [loadedTopups, loadedExtra] = await Promise.all([
      NotesStorage.loadTopups().catch(() => [] as CreditTopupRecord[]),
      NotesStorage.loadExtraSpendingCharges().catch(() => [] as ExtraSpendingCharge[]),
    ]);
    setTopups(loadedTopups);
    setExtraCharges(loadedExtra);
  }, []);

  useEffect(() => {
    if (!initialized) {
      initializeNotes().catch(() => {});
    }
  }, [initialized, initializeNotes]);

  useEffect(() => {
    return appStoreCredits.state.subscribe((next, prev) => {
      if (next.creditedCount !== prev.creditedCount) {
        reloadLocalHistory().catch(() => {});
      }
    });
  }, [reloadLocalHistory]);

  useFocusEffect(
    useCallback(() => {
      reloadLocalHistory().catch(() => {});
      if (usePineNotesStore.getState().wallet.creditKey) {
        refreshWalletBalance().catch(() => {});
        refreshArchiveList().catch(() => {});
      }
    }, [reloadLocalHistory, refreshWalletBalance, refreshArchiveList])
  );

  const handlePullRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        appStoreCredits.enabled ? appStoreCredits.replay().catch(() => {}) : Promise.resolve(),
        reloadLocalHistory(),
        wallet.creditKey ? refreshWalletBalance().catch(() => {}) : Promise.resolve(),
        wallet.creditKey ? refreshArchiveList().catch(() => {}) : Promise.resolve(),
      ]);
    } finally {
      setRefreshing(false);
    }
  }, [reloadLocalHistory, refreshWalletBalance, refreshArchiveList, wallet.creditKey]);

  const months = useMemo(
    () => spendingByMonth(notes, undefined, extraCharges),
    [notes, extraCharges]
  );

  const toggleMonth = (month: string) => {
    hapticSelection();
    setOpenMonths((prev) => {
      const next = new Set(prev);
      if (next.has(month)) next.delete(month);
      else next.add(month);
      return next;
    });
  };

  const safeBalanceMicros = Number.isFinite(wallet.balanceMicros)
    ? Math.max(0, wallet.balanceMicros)
    : 0;
  const hasCredits = hasUsableCredits(wallet);
  const showArchiveSection = archiveEnabled || archivedEpisodes.length > 0;
  const archiveRenewalLabel = useMemo(
    () =>
      estimateArchiveNextRenewalLabel(
        archivedEpisodes.map((e) => e.archivedAtMs),
        archiveEarliestGraceUntilMs
      ),
    [archivedEpisodes, archiveEarliestGraceUntilMs]
  );

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.groupedBackground }}
      contentContainerStyle={[{ paddingBottom: 48 }, readableContent]}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={() => {
            handlePullRefresh().catch(() => {});
          }}
          tintColor={theme.colors.accent}
        />
      }
    >
      {/* 1. Balance & Add Credits */}
      <GroupedSection title="Balance" theme={theme}>
        <View style={styles.balanceCard}>
          <Text
            style={[
              styles.balanceAmount,
              PINE_TYPOGRAPHY.tabular,
              { color: theme.colors.text },
            ]}
          >
            {formatUsdFromMicros(safeBalanceMicros)}
          </Text>
          <Text style={[styles.balanceSub, { color: theme.colors.textSecondary }]}>
            {hasCredits
              ? 'Pay only for what you use. Credits never expire.'
              : 'Add credits to transcribe episodes, ask your notes, or archive shows.'}
          </Text>
          <TouchableOpacity
            activeOpacity={0.82}
            onPress={() => setCreditsModalVisible(true)}
            accessibilityRole="button"
            accessibilityLabel="Add Credits"
            style={[styles.addCreditsBtn, { backgroundColor: theme.colors.accent }]}
          >
            <Ionicons name="add-circle-outline" size={18} color={theme.colors.accentText} />
            <Text chrome style={[styles.addCreditsBtnText, { color: theme.colors.accentText }]}>
              Add Credits
            </Text>
          </TouchableOpacity>
        </View>
      </GroupedSection>

      {/* 2. Notes Spending by Month */}
      <GroupedSection title="Notes" theme={theme}>
        {months.length === 0 ? (
          <View style={styles.emptySection}>
            <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>
              No note spending yet
            </Text>
            <Text style={[styles.emptySub, { color: theme.colors.textSecondary }]}>
              When you capture Spruce notes or use Ask Your Notes, your monthly spending appears here.
            </Text>
          </View>
        ) : (
          months.map((bucket, idx) => {
            const expanded = openMonths.has(bucket.month);
            const isLastMonth = idx === months.length - 1;
            return (
              <View key={bucket.month}>
                <TouchableOpacity
                  activeOpacity={0.7}
                  onPress={() => toggleMonth(bucket.month)}
                  accessibilityRole="button"
                  accessibilityState={{ expanded }}
                  accessibilityLabel={`${formatMonthHeading(bucket.month)}, ${formatUsdFromMicros(bucket.totalMicros)}`}
                  style={[
                    styles.monthRow,
                    (!isLastMonth || expanded) && {
                      borderBottomWidth: StyleSheet.hairlineWidth,
                      borderBottomColor: theme.colors.separator,
                    },
                  ]}
                >
                  <Ionicons
                    name={expanded ? 'chevron-down' : 'chevron-forward'}
                    size={16}
                    color={theme.colors.textSecondary}
                  />
                  <View style={styles.monthTextCol}>
                    <Text style={[styles.monthTitle, { color: theme.colors.text }]}>
                      {formatMonthHeading(bucket.month)}
                    </Text>
                    <Text
                      style={[
                        styles.monthSub,
                        PINE_TYPOGRAPHY.tabular,
                        { color: theme.colors.textSecondary },
                      ]}
                    >
                      {bucket.episodes.length}{' '}
                      {bucket.episodes.length === 1 ? 'item' : 'items'}
                    </Text>
                  </View>
                  <Text
                    style={[
                      styles.monthTotal,
                      PINE_TYPOGRAPHY.tabular,
                      { color: theme.colors.text },
                    ]}
                  >
                    {formatUsdFromMicros(bucket.totalMicros)}
                  </Text>
                </TouchableOpacity>

                {expanded
                  ? bucket.episodes.map((ep, epIdx) => {
                      const isExtraCharge =
                        ep.episodeKey.startsWith('ask:') || ep.episodeKey.startsWith('clip:');
                      const isLastEp = isLastMonth && epIdx === bucket.episodes.length - 1;
                      const rowStyle = [
                        styles.episodeRow,
                        { backgroundColor: theme.colors.surfaceElevated },
                        !isLastEp && {
                          borderBottomWidth: StyleSheet.hairlineWidth,
                          borderBottomColor: theme.colors.separator,
                        },
                      ];
                      const content = (
                        <>
                          <View style={styles.episodeTextCol}>
                            <Text
                              numberOfLines={1}
                              style={[styles.episodeTitle, { color: theme.colors.text }]}
                            >
                              {ep.title}
                            </Text>
                            <Text
                              numberOfLines={1}
                              style={[
                                styles.episodeSub,
                                PINE_TYPOGRAPHY.tabular,
                                { color: theme.colors.textSecondary },
                              ]}
                            >
                              {ep.showTitle} · {formatShortDate(ep.at)}
                            </Text>
                          </View>
                          <Text
                            style={[
                              styles.episodeCost,
                              PINE_TYPOGRAPHY.tabular,
                              { color: theme.colors.textSecondary },
                            ]}
                          >
                            {formatUsdFromMicros(ep.costMicros)}
                          </Text>
                        </>
                      );
                      if (isExtraCharge) {
                        return (
                          <View
                            key={`${ep.episodeKey}-${epIdx}`}
                            accessible
                            accessibilityLabel={`${ep.title}, ${formatShortDate(ep.at)}, ${formatUsdFromMicros(ep.costMicros)}`}
                            style={rowStyle}
                          >
                            {content}
                          </View>
                        );
                      }
                      return (
                        <TouchableOpacity
                          key={`${ep.episodeKey}-${epIdx}`}
                          activeOpacity={0.7}
                          accessibilityRole="button"
                          accessibilityLabel={`${ep.title}, ${ep.showTitle}, ${formatUsdFromMicros(ep.costMicros)}`}
                          onPress={() => {
                            router.push(`/note/${encodeURIComponent(ep.episodeKey)}`);
                          }}
                          style={rowStyle}
                        >
                          {content}
                        </TouchableOpacity>
                      );
                    })
                  : null}
              </View>
            );
          })
        )}
      </GroupedSection>

      {/* 3. Archive (hidden when there is no Archive plan) */}
      {showArchiveSection ? (
        <GroupedSection title="Archive" theme={theme}>
          <SettingsRow
            title="Monthly Cost"
            value={formatArchiveMonthlyCost(archiveMonthlyCostMicros)}
            theme={theme}
          />
          <SettingsRow
            title="Storage Used"
            value={`${formatArchiveSize(archiveTotalBytes)} (${archivedEpisodes.length})`}
            theme={theme}
          />
          <SettingsRow
            title="Next Renewal"
            value={archiveRenewalLabel}
            onPress={() => router.push('/settings/archive')}
            isLast
            theme={theme}
          />
        </GroupedSection>
      ) : null}

      {/* 4. Top-ups */}
      <GroupedSection
        title="Top-ups"
        footer="Top-ups before version 1.0.1 aren't listed."
        theme={theme}
      >
        {topups.length === 0 ? (
          <View style={styles.emptySection}>
            <Text style={[styles.emptySub, { color: theme.colors.textSecondary }]}>
              No top-ups recorded yet.
            </Text>
          </View>
        ) : (
          topups.map((item, idx) => (
            <View
              key={item.id}
              style={[
                styles.topupRow,
                idx < topups.length - 1 && {
                  borderBottomWidth: StyleSheet.hairlineWidth,
                  borderBottomColor: theme.colors.separator,
                },
              ]}
            >
              <View style={styles.episodeTextCol}>
                <Text style={[styles.topupTitle, { color: theme.colors.text }]}>
                  {topupMethodLabel(item.method)}
                </Text>
                <Text
                  style={[
                    styles.episodeSub,
                    PINE_TYPOGRAPHY.tabular,
                    { color: theme.colors.textSecondary },
                  ]}
                >
                  {formatShortDate(item.createdAt)}
                </Text>
              </View>
              <Text
                style={[
                  styles.topupAmount,
                  PINE_TYPOGRAPHY.tabular,
                  { color: theme.colors.accent },
                ]}
              >
                +{formatUsdFromMicros(item.amountMicros)}
              </Text>
            </View>
          ))
        )}
      </GroupedSection>

      <NotesCreditsModal
        visible={creditsModalVisible}
        theme={theme}
        onClose={() => setCreditsModalVisible(false)}
        onTopupCompleted={() => {
          reloadLocalHistory().catch(() => {});
        }}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  balanceCard: {
    paddingHorizontal: 16,
    paddingVertical: 18,
    alignItems: 'center',
    gap: 8,
  },
  balanceAmount: {
    fontSize: 34,
    fontWeight: '700',
  },
  balanceSub: {
    fontSize: 13.5,
    textAlign: 'center',
    lineHeight: 19,
  },
  addCreditsBtn: {
    marginTop: 6,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 44,
    paddingHorizontal: 20,
    borderRadius: 11,
  },
  addCreditsBtnText: {
    fontSize: 15,
    fontWeight: '700',
  },
  emptySection: {
    paddingHorizontal: 16,
    paddingVertical: 16,
    gap: 4,
  },
  emptyTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  emptySub: {
    fontSize: 13.5,
    lineHeight: 19,
  },
  monthRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 12,
    minHeight: 48,
    gap: 10,
  },
  monthTextCol: {
    flex: 1,
  },
  monthTitle: {
    fontSize: 16,
    fontWeight: '600',
  },
  monthSub: {
    fontSize: 12.5,
    marginTop: 1,
  },
  monthTotal: {
    fontSize: 16,
    fontWeight: '600',
  },
  episodeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: 38,
    paddingRight: 14,
    paddingVertical: 10,
    gap: 10,
  },
  episodeTextCol: {
    flex: 1,
  },
  episodeTitle: {
    fontSize: 14.5,
    fontWeight: '500',
  },
  episodeSub: {
    fontSize: 12,
    marginTop: 2,
  },
  episodeCost: {
    fontSize: 14,
    fontWeight: '600',
  },
  topupRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 10,
  },
  topupTitle: {
    fontSize: 15.5,
    fontWeight: '600',
  },
  topupAmount: {
    fontSize: 15.5,
    fontWeight: '700',
  },
});

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import { Text } from '../ScaledText';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  BackfillEstimateResult,
  formatUsdFromMicros,
  usePineNotesStore,
} from '../../engine/notes/notesService';
import { hapticNotification } from '../../engine/utils/haptics';
import { PINE_TYPOGRAPHY, PineTheme } from '../../theme/theme';
import { bottomSheetMaxHeight, horizontalSafePadding } from '../layoutMath';

const BACKFILL_DIALOG_PADDING = 18;

const ESTIMATE_FALLBACK_NOTICE = "Couldn't check shared notes. Estimate assumes full price.";

export interface BackfillPromptProps {
  visible: boolean;
  pendingCount: number;
  theme: PineTheme;
  onClose: () => void;
  onOpenCredits: (suggestedUsd?: number) => void;
}

/** Modal estimating and confirming batch transcription of queued episodes waiting for credits. */
export function BackfillPrompt({
  visible,
  pendingCount,
  theme,
  onClose,
  onOpenCredits,
}: BackfillPromptProps) {
  const insets = useSafeAreaInsets();
  const wallet = usePineNotesStore((s) => s.wallet);
  const estimateBackfillForPending = usePineNotesStore((s) => s.estimateBackfillForPending);
  const runBackfillForPending = usePineNotesStore((s) => s.runBackfillForPending);
  const dismissPendingBackfill = usePineNotesStore((s) => s.dismissPendingBackfill);

  const [estimating, setEstimating] = useState(false);
  const [estimate, setEstimate] = useState<BackfillEstimateResult | null>(null);
  const [estimateError, setEstimateError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const runningRef = useRef(false);
  const [estimateNonce, setEstimateNonce] = useState(0);

  const retryEstimate = useCallback(() => {
    setEstimateNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    Promise.resolve().then(async () => {
      if (cancelled) return;
      setEstimating(true);
      setEstimate(null);
      setEstimateError(null);
      try {
        const result = await estimateBackfillForPending();
        if (!cancelled) setEstimate(result);
      } catch (err) {
        if (!cancelled) {
          setEstimateError(
            err instanceof Error ? err.message : "Couldn't calculate the cost. Check your connection."
          );
        }
      } finally {
        if (!cancelled) setEstimating(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [visible, pendingCount, estimateNonce, estimateBackfillForPending]);

  const handleConfirm = async () => {
    if (runningRef.current) return;
    runningRef.current = true;
    setRunning(true);
    try {
      const res = await runBackfillForPending();
      onClose();
      hapticNotification();
      const parts: string[] = [];
      if (res.readyCount > 0) parts.push(`${res.readyCount} ready now`);
      if (res.queuedCount > 0) parts.push(`${res.queuedCount} transcribing now`);
      if (res.stoppedForCredits) parts.push('paused early because credit balance reached $0.00');
      if (res.stoppedForOutage) parts.push('paused because Notes is briefly unavailable');
      if (res.failedCount > 0) parts.push(`${res.failedCount} failed`);
      Alert.alert(
        'Processing Queued Episodes',
        parts.length > 0 ? parts.join(' · ') : 'All queued episodes processed.'
      );
    } catch (err) {
      Alert.alert(
        'Queue Error',
        err instanceof Error ? err.message : 'Could not process queued episodes right now.'
      );
    } finally {
      runningRef.current = false;
      setRunning(false);
    }
  };

  const renderRetryNotice = (message: string, color: string) => (
    <View style={[styles.noticeCard, { backgroundColor: theme.colors.surface, borderColor: color }]}>
      <Text style={[styles.noticeText, { color }]}>{message}</Text>
      <TouchableOpacity onPress={retryEstimate} style={styles.retryLink}>
        <Text style={{ color: theme.colors.accent, fontWeight: '600', fontSize: 13 }}>Try Again</Text>
      </TouchableOpacity>
    </View>
  );

  const needsTopup = Boolean(estimate && wallet.balanceMicros < estimate.totalEstimatedMicros);
  const { height: windowHeight } = useWindowDimensions();
  const handleClose = () => {
    if (!running) onClose();
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={handleClose}
    >
      {/* The tap-to-close backdrop sits behind the sheet, not around it, so the cost
          scroll view works on iOS and Android at large text. */}
      <View style={styles.backdrop}>
        <Pressable
          accessible={false}
          importantForAccessibility="no"
          style={StyleSheet.absoluteFill}
          onPress={handleClose}
        />
        <View
          accessibilityViewIsModal
          onAccessibilityEscape={handleClose}
          style={[
            styles.dialog,
            {
              backgroundColor: theme.colors.surfaceElevated,
              borderColor: theme.colors.border,
              ...horizontalSafePadding(insets, BACKFILL_DIALOG_PADDING),
              paddingBottom: Math.max(18, insets.bottom + 8),
              maxHeight: bottomSheetMaxHeight(windowHeight, insets.top),
            },
          ]}
        >
          {/* The cost scrolls at large text; the buttons below it always stay on screen. */}
          <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent} bounces={false}>
            <View style={styles.headerRow}>
              <Text style={[styles.title, { color: theme.colors.text }]}>
                Process {pendingCount} Queued Episode{pendingCount === 1 ? '' : 's'}?
              </Text>
              <TouchableOpacity
                disabled={running}
                onPress={onClose}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Not now, keep episodes queued"
                accessibilityState={{ disabled: running }}
              >
                <Ionicons name="close" size={22} color={theme.colors.textSecondary} />
              </TouchableOpacity>
            </View>

            <Text style={[styles.sub, { color: theme.colors.textSecondary }]}>
              {pendingCount} episode{pendingCount === 1 ? ' is' : 's are'} waiting for notes from
              when your balance was $0.00.
            </Text>

            {estimating ? (
              <View style={styles.loading}>
                <ActivityIndicator color={theme.colors.accent} />
                <Text style={{ color: theme.colors.textSecondary, marginTop: 8, fontSize: 13 }}>
                  Calculating your cost…
                </Text>
              </View>
            ) : estimate ? (
              <View
                style={[
                  styles.estimateCard,
                  { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
                ]}
              >
                <View style={styles.estimateRow}>
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 13 }}>
                    Estimated Total Charge
                  </Text>
                  <Text style={[styles.totalCost, PINE_TYPOGRAPHY.tabular, { color: theme.colors.text }]}>
                    ~{formatUsdFromMicros(estimate.totalEstimatedMicros, { showSubCent: true })}
                  </Text>
                </View>
                <View style={styles.estimateRow}>
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 13 }}>
                    Episodes to process
                  </Text>
                  <Text style={{ color: theme.colors.text, fontWeight: '600', fontSize: 13 }}>
                    {estimate.cachedCount + estimate.freshCount} episode
                    {estimate.cachedCount + estimate.freshCount === 1 ? '' : 's'}
                  </Text>
                </View>
                <View style={styles.estimateRow}>
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 13 }}>
                    Your Current Balance
                  </Text>
                  <Text
                    style={[
                      PINE_TYPOGRAPHY.tabular,
                      {
                        color: needsTopup ? theme.colors.warning : theme.colors.accent,
                        fontWeight: '700',
                        fontSize: 13,
                      },
                    ]}
                  >
                    {formatUsdFromMicros(wallet.balanceMicros)}
                  </Text>
                </View>
              </View>
            ) : estimateError ? (
              renderRetryNotice(estimateError, theme.colors.destructive)
            ) : null}

            {!estimating && estimate?.fallbackError
              ? renderRetryNotice(ESTIMATE_FALLBACK_NOTICE, theme.colors.warning)
              : null}
          </ScrollView>

          {needsTopup && estimate ? (
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel="Add credits"
              onPress={() => {
                const neededUsd = Math.max(2, Math.ceil(estimate.totalEstimatedUsd));
                onClose();
                // Wait for this Modal to finish dismissing on iOS before opening the credits sheet.
                setTimeout(() => onOpenCredits(neededUsd), 250);
              }}
              style={[styles.primaryBtn, { backgroundColor: theme.colors.accent }]}
            >
              <Ionicons name="flash" size={17} color={theme.colors.accentText} />
              <Text chrome style={[styles.primaryText, { color: theme.colors.accentText }]}>
                Add Credits
              </Text>
            </TouchableOpacity>
          ) : (
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityState={{ disabled: estimating || running || !estimate, busy: running }}
              disabled={estimating || running || !estimate}
              onPress={() => {
                handleConfirm().catch(() => {});
              }}
              style={[
                styles.primaryBtn,
                {
                  backgroundColor: theme.colors.accent,
                  opacity: estimating || running || !estimate ? 0.5 : 1,
                },
              ]}
            >
              {running ? (
                <ActivityIndicator size="small" color={theme.colors.accentText} />
              ) : (
                <Text chrome style={[styles.primaryText, { color: theme.colors.accentText }]}>
                  {estimate
                    ? `Process Queued (~${formatUsdFromMicros(estimate.totalEstimatedMicros, {
                        showSubCent: true,
                      })})`
                    : 'Process Queued'}
                </Text>
              )}
            </TouchableOpacity>
          )}

          <View style={styles.secondaryRow}>
            <TouchableOpacity
              accessibilityRole="button"
              disabled={running}
              onPress={onClose}
              style={styles.linkBtn}
            >
              <Text chrome style={{ color: theme.colors.textSecondary, fontWeight: '600' }}>
                Not Now
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              accessibilityRole="button"
              disabled={running}
              onPress={() => {
                Alert.alert(
                  'Clear Queued Episodes?',
                  'Remove queued episodes from the list? Your existing ready notes are untouched.',
                  [
                    { text: 'Cancel', style: 'cancel' },
                    {
                      text: 'Clear',
                      style: 'destructive',
                      onPress: () => {
                        dismissPendingBackfill()
                          .then(() => onClose())
                          .catch(() => {});
                      },
                    },
                  ]
                );
              }}
              style={styles.linkBtn}
            >
              <Text chrome style={{ color: theme.colors.destructive, fontWeight: '600' }}>
                Clear Queued
              </Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.48)', justifyContent: 'flex-end' },
  dialog: { borderTopLeftRadius: 18, borderTopRightRadius: 18, borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 18, gap: 12 },
  scroll: { flexShrink: 1 },
  scrollContent: { gap: 12 },
  headerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  title: { fontSize: 17, fontWeight: '700', flex: 1 },
  sub: { fontSize: 13, lineHeight: 19 },
  loading: { alignItems: 'center', paddingVertical: 18 },
  estimateCard: { padding: 12, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, gap: 8 },
  // Wraps: at large text a value moves under its label instead of past the screen's edge.
  estimateRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 8,
  },
  totalCost: { fontSize: 18, fontWeight: '800' },
  noticeCard: { padding: 10, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, gap: 6 },
  noticeText: { fontSize: 13, lineHeight: 18 },
  retryLink: { alignSelf: 'flex-start' },
  primaryBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, minHeight: 46, paddingVertical: 8, borderRadius: 11 },
  primaryText: { fontWeight: '800', fontSize: 15 },
  secondaryRow: { flexDirection: 'row', justifyContent: 'space-around', paddingTop: 4 },
  linkBtn: { paddingVertical: 8, paddingHorizontal: 14 },
});

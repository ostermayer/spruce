import React, { useEffect } from 'react';
import { AccessibilityInfo, StyleSheet, TouchableOpacity, View } from 'react-native';
import { Text } from './ScaledText';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { usePineStore } from '../store/usePineStore';
import { usePineTheme } from '../theme/theme';

/** Space for the tab bar plus the mini player, so the HUD covers neither. */
const TAB_BAR_CLEARANCE = 120;
const SIDE_MARGIN = 12;

/**
 * Undo for a swipe Delete. The store keeps the episode's played state and file for a few
 * seconds; Undo restores both. Mount once, above the navigator.
 */
export function DismissUndoHud() {
  const pending = usePineStore((s) => s.pendingDismissUndo);
  const undoDismissEpisode = usePineStore((s) => s.undoDismissEpisode);
  const theme = usePineTheme();
  const insets = useSafeAreaInsets();

  useEffect(() => {
    if (pending) AccessibilityInfo.announceForAccessibility(`Deleted ${pending.title}. Undo available.`);
  }, [pending]);

  if (!pending) return null;

  return (
    <View
      pointerEvents="box-none"
      style={[
        styles.wrap,
        {
          bottom: insets.bottom + TAB_BAR_CLEARANCE,
          // Clear of iPhone Duo's side camera and vertical status bar.
          left: SIDE_MARGIN + insets.left,
          right: SIDE_MARGIN + insets.right,
        },
      ]}
    >
      <View
        accessibilityLiveRegion="polite"
        style={[styles.hud, { backgroundColor: theme.colors.surfaceElevated }]}
      >
        <Text chrome numberOfLines={1} style={[styles.message, { color: theme.colors.text }]}>
          Deleted “{pending.title}”
        </Text>
        <TouchableOpacity
          onPress={() => {
            undoDismissEpisode().catch(() => {});
          }}
          hitSlop={10}
          accessibilityRole="button"
          accessibilityLabel={`Undo delete of ${pending.title}`}
        >
          <Text chrome style={[styles.undo, { color: theme.colors.accent }]}>Undo</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    position: 'absolute',
    alignItems: 'center',
  },
  hud: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 16,
    maxWidth: 480,
    width: '100%',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderRadius: 14,
    shadowColor: '#000',
    shadowOpacity: 0.18,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
    elevation: 6,
  },
  message: {
    flex: 1,
    fontSize: 15,
  },
  undo: {
    fontSize: 15,
    fontWeight: '600',
  },
});

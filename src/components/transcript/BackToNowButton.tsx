import React from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { PineTheme } from '../../theme/theme';
import { useDetailMiniPlayerShown } from '../DetailMiniPlayer';
import { Text } from '../ScaledText';

const EDGE_GAP = 12;
const MIN_TOUCH_SIZE = 44;

/**
 * Floats over the end of a transcript. Render it in the screen's own container: the now-playing
 * bar sits below that and covers the bottom safe area while it shows.
 */
export function BackToNowButton({ theme, onPress }: { theme: PineTheme; onPress: () => void }) {
  const insets = useSafeAreaInsets();
  const barShown = useDetailMiniPlayerShown();
  return (
    <View
      pointerEvents="box-none"
      style={[styles.place, { bottom: EDGE_GAP + (barShown ? 0 : insets.bottom) }]}
    >
      <TouchableOpacity
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel="Back to now"
        style={[styles.button, { backgroundColor: theme.colors.accent }]}
      >
        <Ionicons name="locate" size={16} color={theme.colors.accentText} />
        <Text chrome style={[styles.label, { color: theme.colors.accentText }]}>
          Back to now
        </Text>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  place: { position: 'absolute', left: 0, right: 0, alignItems: 'center' },
  button: {
    minHeight: MIN_TOUCH_SIZE,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 18,
    paddingVertical: 8,
    borderRadius: MIN_TOUCH_SIZE / 2,
  },
  label: { fontSize: 14.5, fontWeight: '700' },
});

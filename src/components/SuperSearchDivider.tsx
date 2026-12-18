import React from 'react';
import { StyleSheet, View } from 'react-native';
import { Text } from './ScaledText';
import { Ionicons } from '@expo/vector-icons';
import { PineTheme } from '../theme/theme';

export const SUPER_SEARCH_LABEL = 'Super Search';
const SUPER_SEARCH_CAPTION = 'Related to your search';

/**
 * Quiet header above results that Super Search found through related words, so the
 * listener can tell them from direct matches. Announced as one header.
 */
export function SuperSearchDivider({ theme }: { theme: PineTheme }) {
  return (
    <View
      accessible
      accessibilityRole="header"
      accessibilityLabel={`${SUPER_SEARCH_LABEL}. ${SUPER_SEARCH_CAPTION}`}
      style={[styles.row, { borderBottomColor: theme.colors.separator }]}
    >
      <Ionicons name="sparkles" size={13} color={theme.colors.accent} />
      <Text style={[styles.label, { color: theme.colors.accent }]}>{SUPER_SEARCH_LABEL}</Text>
      <Text style={[styles.caption, { color: theme.colors.textSecondary }]} numberOfLines={1}>
        {SUPER_SEARCH_CAPTION}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  label: { fontSize: 13, fontWeight: '600' },
  caption: { fontSize: 13, flexShrink: 1 },
});

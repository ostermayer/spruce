import React from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { Text } from '../ScaledText';
import { useIsFocused } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { EpisodeNote } from '../../engine/notes/notesModel';
import { PineTheme } from '../../theme/theme';
import { useAppActive } from '../DowncastUI';

function ProcessingStatusPill({ theme }: { theme: PineTheme }) {
  const isFocused = useIsFocused();
  const appActive = useAppActive();
  return (
    <View style={[styles.pill, { backgroundColor: theme.colors.surfaceHighlight }]}>
      <ActivityIndicator
        animating={isFocused && appActive}
        size={10}
        color={theme.colors.accent}
      />
      <Text chrome style={[styles.text, { color: theme.colors.textSecondary }]}>
        Transcribing…
      </Text>
    </View>
  );
}

/** Compact note processing status pill reused on document rows and the processing list. */
export const NoteStatusPill = React.memo(function NoteStatusPill({
  note,
  theme,
}: {
  note: EpisodeNote;
  theme: PineTheme;
}) {
  if (note.status === 'ready') {
    return (
      <View style={[styles.pill, { backgroundColor: theme.colors.accentSubtle }]}>
        <Ionicons name="checkmark-circle" size={12} color={theme.colors.accent} />
        <Text chrome style={[styles.text, { color: theme.colors.accent }]}>Ready</Text>
      </View>
    );
  }
  if (note.status === 'queued') {
    return (
      <View style={[styles.pill, { backgroundColor: theme.colors.surfaceHighlight }]}>
        <Ionicons name="time-outline" size={12} color={theme.colors.textSecondary} />
        <Text chrome style={[styles.text, { color: theme.colors.textSecondary }]}>Queued</Text>
      </View>
    );
  }
  if (note.status === 'processing') {
    return <ProcessingStatusPill theme={theme} />;
  }
  if (note.status === 'pending_backfill') {
    return (
      <View style={[styles.pill, { backgroundColor: theme.colors.surfaceHighlight }]}>
        <Ionicons name="time-outline" size={12} color={theme.colors.warning} />
        <Text chrome style={[styles.text, { color: theme.colors.warning }]}>Waiting for credits</Text>
      </View>
    );
  }
  return (
    <View style={[styles.pill, { backgroundColor: theme.colors.destructiveSubtle }]}>
      <Ionicons name="alert-circle-outline" size={12} color={theme.colors.destructive} />
      <Text chrome style={[styles.text, { color: theme.colors.destructive }]}>Failed</Text>
    </View>
  );
});

const styles = StyleSheet.create({
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
  },
  text: {
    fontSize: 11,
    fontWeight: '600',
  },
});

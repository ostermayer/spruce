import React from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { EpisodeNote } from '../../engine/notes/notesModel';
import { PineTheme } from '../../theme/theme';

/** Compact note processing status pill reused on document rows and the processing list. */
export function NoteStatusPill({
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
        <Text style={[styles.text, { color: theme.colors.accent }]}>Ready</Text>
      </View>
    );
  }
  if (note.status === 'queued' || note.status === 'processing') {
    return (
      <View style={[styles.pill, { backgroundColor: theme.colors.surfaceHighlight }]}>
        <ActivityIndicator size={10} color={theme.colors.accent} />
        <Text style={[styles.text, { color: theme.colors.textSecondary }]}>
          {note.status === 'processing' ? 'Transcribing…' : 'Queued'}
        </Text>
      </View>
    );
  }
  if (note.status === 'pending_backfill') {
    return (
      <View style={[styles.pill, { backgroundColor: theme.colors.surfaceHighlight }]}>
        <Ionicons name="time-outline" size={12} color={theme.colors.warning} />
        <Text style={[styles.text, { color: theme.colors.warning }]}>Waiting for credits</Text>
      </View>
    );
  }
  return (
    <View style={[styles.pill, { backgroundColor: theme.colors.destructiveSubtle }]}>
      <Ionicons name="alert-circle-outline" size={12} color={theme.colors.destructive} />
      <Text style={[styles.text, { color: theme.colors.destructive }]}>Failed</Text>
    </View>
  );
}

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

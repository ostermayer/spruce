import React from 'react';
import {
  AccessibilityActionEvent,
  Pressable,
  StyleSheet,
  TouchableOpacity,
  View,
} from 'react-native';
import { Text } from '../ScaledText';
import { useEffectiveFontScale } from '../../theme/textSizeContext';
import { Ionicons } from '@expo/vector-icons';
import { EpisodeNote } from '../../engine/notes/notesModel';
import { LibraryDocument } from '../../engine/notes/notesLibrary';
import { failedNoteRecaptureHint } from '../../engine/notes/storedNoteCapture';
import { formatDurationCompact } from '../../engine/utils/formatters';
import { spokenDuration } from '../../engine/utils/uiLabels';
import { PINE_TYPOGRAPHY, PineTheme } from '../../theme/theme';
import { SwipeToDeleteRow } from '../SwipeToDeleteRow';
import { NoteStatusPill } from './NoteStatusPill';

const SHARE_ACTION = { name: 'share', label: 'Share .md' } as const;
const DELETE_ACTION = { name: 'delete', label: 'Delete note' } as const;
const RETRY_ACTION = { name: 'retry', label: 'Retry note' } as const;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatPublishDate(epochMs: number): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return '';
  const d = new Date(epochMs);
  if (Number.isNaN(d.getTime())) return '';
  const nowYear = new Date().getUTCFullYear();
  const y = d.getUTCFullYear();
  const base = `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
  return y === nowYear ? base : `${base}, ${y}`;
}

function statusSpeechSuffix(note: EpisodeNote): string {
  if (note.status === 'ready') return '';
  if (note.status === 'processing') return 'Transcribing';
  if (note.status === 'queued') return 'Queued';
  if (note.status === 'pending_backfill') return 'Waiting for credits';
  return note.errorMessage ? `Failed. ${note.errorMessage}` : 'Failed';
}

export interface NoteDocumentRowProps {
  note?: EpisodeNote;
  document?: LibraryDocument;
  theme: PineTheme;
  indented?: boolean;
  onOpen: (target: LibraryDocument) => void;
  onShare: (target: LibraryDocument) => void;
  onDelete: (target: LibraryDocument) => void;
  onRetry?: (note: EpisodeNote) => void;
}

/**
 * Single note document row shared by Folders detail, Tree view, and Processing list.
 * Supports both Spruce notes and personal-only ("My Notes") documents.
 */
export function NoteDocumentRow({
  note: directNote,
  document,
  theme,
  indented = false,
  onOpen,
  onShare,
  onDelete,
  onRetry,
}: NoteDocumentRowProps) {
  const fontScale = useEffectiveFontScale();
  const doc: LibraryDocument = document ?? {
    episodeKey: directNote!.episodeKey,
    note: directNote,
    podcastTitle: directNote!.podcastTitle,
    episodeTitle: directNote!.episodeTitle,
    artworkUrl: directNote!.artworkUrl,
    publishedAt: directNote!.publishedAt,
    lastActivityAt: directNote!.listenedAt || directNote!.createdAt,
  };
  const note = doc.note;
  const hasPersonal = Boolean(doc.personal?.markdown.trim());
  const isPersonalOnly = !note && hasPersonal;
  const canShare = Boolean(note?.status === 'ready' || isPersonalOnly);

  const dateStr = formatPublishDate(doc.publishedAt || doc.lastActivityAt);
  const durationSec = note?.durationSec ?? 0;
  const durationStr = durationSec > 0 ? formatDurationCompact(durationSec * 1000) : '';
  const spokenTime = durationSec > 0 ? spokenDuration(durationSec * 1000) : '';
  const statusSpeech = note ? statusSpeechSuffix(note) : 'My Notes';
  // The visible row cuts the error to two lines, so the recovery hint is spoken only.
  const recaptureHint = note ? failedNoteRecaptureHint(note) : undefined;
  const rowLabel = [dateStr, doc.episodeTitle, spokenTime, statusSpeech, recaptureHint]
    .filter(Boolean)
    .join(', ');

  const actions = [
    ...(canShare ? [SHARE_ACTION] : []),
    ...(note?.status === 'failed' && onRetry ? [RETRY_ACTION] : []),
    DELETE_ACTION,
  ];

  const handleAccessibilityAction = (event: AccessibilityActionEvent) => {
    const name = event.nativeEvent.actionName;
    if (name === SHARE_ACTION.name) onShare(doc);
    else if (name === RETRY_ACTION.name && note) onRetry?.(note);
    else if (name === DELETE_ACTION.name) onDelete(doc);
  };

  return (
    <SwipeToDeleteRow
      enabled
      actionLabel="Delete"
      actionIcon="trash-outline"
      allowFullSwipe={false}
      accessibilityLabel={`Delete note ${doc.episodeTitle}`}
      onAction={() => onDelete(doc)}
    >
      <View
        style={[
          styles.row,
          {
            backgroundColor: theme.colors.surface,
            borderBottomColor: theme.colors.separator,
            paddingLeft: indented ? 34 : 16,
          },
        ]}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={rowLabel}
          accessibilityActions={actions}
          onAccessibilityAction={handleAccessibilityAction}
          onPress={() => onOpen(doc)}
          style={({ pressed }) => [styles.mainArea, pressed && { opacity: 0.65 }]}
        >
          <Ionicons
            name={isPersonalOnly ? 'create-outline' : 'document-text-outline'}
            size={18}
            color={
              note?.status === 'failed' ? theme.colors.destructive : theme.colors.textSecondary
            }
            style={styles.docIcon}
          />
          <View style={styles.textCol}>
            <Text
              numberOfLines={fontScale > 1.35 ? 4 : 2}
              style={[styles.title, { color: theme.colors.text }]}
            >
              {doc.episodeTitle}
            </Text>
            <View style={styles.metaRow}>
              {dateStr ? (
                <Text style={[styles.metaText, PINE_TYPOGRAPHY.tabular, { color: theme.colors.textSecondary }]}>
                  {dateStr}
                </Text>
              ) : null}
              {dateStr && durationStr ? (
                <Text style={[styles.metaDot, { color: theme.colors.textTertiary }]}>·</Text>
              ) : null}
              {durationStr ? (
                <Text style={[styles.metaText, PINE_TYPOGRAPHY.tabular, { color: theme.colors.textSecondary }]}>
                  {durationStr}
                </Text>
              ) : null}
              {isPersonalOnly ? (
                <View style={[styles.myNotesPill, { backgroundColor: theme.colors.surfaceHighlight }]}>
                  <Text chrome style={[styles.myNotesPillText, { color: theme.colors.textSecondary }]}>
                    My Notes
                  </Text>
                </View>
              ) : note && note.status !== 'ready' ? (
                <NoteStatusPill note={note} theme={theme} />
              ) : null}
            </View>
            {note?.status === 'failed' && note.errorMessage ? (
              <Text
                numberOfLines={2}
                style={[styles.errorText, { color: theme.colors.destructive }]}
              >
                {note.errorMessage}
              </Text>
            ) : null}
          </View>
        </Pressable>

        {canShare ? (
          <TouchableOpacity
            onPress={() => onShare(doc)}
            accessibilityRole="button"
            accessibilityLabel={`Share ${doc.episodeTitle} as Markdown`}
            style={styles.actionBtn}
          >
            <Ionicons name="share-outline" size={19} color={theme.colors.accent} />
          </TouchableOpacity>
        ) : note?.status === 'failed' && onRetry ? (
          <TouchableOpacity
            onPress={() => onRetry(note)}
            accessibilityRole="button"
            accessibilityLabel={`Retry ${doc.episodeTitle}`}
            style={styles.actionBtn}
          >
            <Ionicons name="refresh-outline" size={19} color={theme.colors.accent} />
          </TouchableOpacity>
        ) : null}
      </View>
    </SwipeToDeleteRow>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingRight: 8,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  mainArea: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    paddingVertical: 2,
  },
  docIcon: { marginTop: 2 },
  textCol: { flex: 1, gap: 4 },
  title: {
    fontSize: 15,
    fontWeight: '600',
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  metaText: { fontSize: 12 },
  metaDot: { fontSize: 12 },
  myNotesPill: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999 },
  myNotesPillText: { fontSize: 11, fontWeight: '600' },
  errorText: { fontSize: 12, lineHeight: 16 },
  actionBtn: {
    minWidth: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
});

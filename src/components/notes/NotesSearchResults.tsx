import React, { useMemo } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Platform,
  StyleSheet,
  TouchableOpacity,
  View,
} from 'react-native';
import { Text } from '../ScaledText';
import { router } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import {
  EpisodeNote,
  findLibraryEpisodeForNote,
  findOwnLibraryEpisodeForNote,
  formatTimestampSec,
  HybridSearchResult,
  NoteAudioClip,
  NoteSearchHit,
  usePineNotesStore,
} from '../../engine/notes/notesService';
import { usePineStore } from '../../store/usePineStore';
import { canShareClipLink } from '../../engine/notes/shareClipLink';
import { formatRelativeDate } from '../../engine/utils/formatters';
import { noteRowLabel } from '../../engine/utils/uiLabels';
import { PINE_TYPOGRAPHY, PineTheme } from '../../theme/theme';
import { PodcastArtwork } from '../PodcastArtwork';
import { READABLE_COLUMN } from '../layoutMath';
import { useChromeRaise } from '../../theme/textSizeContext';

export interface NotesSearchResultsProps {
  hits: NoteSearchHit[];
  hybridResult: HybridSearchResult | null;
  allTopics: string[];
  exportingClipKey: string | null;
  theme: PineTheme;
  onPlayOrRedownload: (note: EpisodeNote, mode: 'play' | 'download', startSec?: number) => void;
  onPlayClip: (note: EpisodeNote, clip: NoteAudioClip) => void;
  onShareClipMp3: (note: EpisodeNote, clip: NoteAudioClip) => void;
  onShareClipLink?: (note: EpisodeNote, clip: NoteAudioClip) => void;
}

function AiAnswerSummary({
  hybridResult,
  allTopics,
  theme,
}: {
  hybridResult: HybridSearchResult | null;
  allTopics: string[];
  theme: PineTheme;
}) {
  if (!hybridResult?.aiAnswer && allTopics.length === 0) return null;
  return (
    <View
      style={[
        styles.aiCard,
        { backgroundColor: theme.colors.surface, borderColor: theme.colors.accent },
      ]}
    >
      {hybridResult?.aiAnswer ? (
        <>
          <View style={styles.aiHeader}>
            <Ionicons name="sparkles" size={15} color={theme.colors.accent} />
            <Text style={[styles.aiHeading, { color: theme.colors.text }]}>AI Search Summary</Text>
            {hybridResult.dateRangeLabel ? (
              <View style={[styles.dateChip, { backgroundColor: theme.colors.surfaceHighlight }]}>
                <Text chrome style={[styles.dateChipText, { color: theme.colors.textSecondary }]}>
                  {hybridResult.dateRangeLabel}
                </Text>
              </View>
            ) : null}
          </View>
          <Text style={[styles.aiBody, { color: theme.colors.text }]}>{hybridResult.aiAnswer}</Text>
        </>
      ) : null}
      {allTopics.length > 0 ? (
        <View style={{ gap: 6, marginTop: hybridResult?.aiAnswer ? 6 : 0 }}>
          <Text style={[styles.topicsLabel, { color: theme.colors.textSecondary }]}>
            TOPICS COVERED ACROSS MATCHES
          </Text>
          <View style={styles.topicsWrap}>
            {allTopics.map((topic, idx) => (
              <View
                key={`topic-${idx}`}
                style={[
                  styles.topicPill,
                  { backgroundColor: theme.colors.surfaceHighlight, borderColor: theme.colors.border },
                ]}
              >
                <Text style={[styles.topicText, { color: theme.colors.text }]}>{topic}</Text>
              </View>
            ))}
          </View>
        </View>
      ) : null}
    </View>
  );
}

/** Search results list preserving AI summary, topics, clips, and direct play/transcript actions. */
export function NotesSearchResults({
  hits,
  hybridResult,
  allTopics,
  exportingClipKey,
  theme,
  onPlayOrRedownload,
  onPlayClip,
  onShareClipMp3,
  onShareClipLink,
}: NotesSearchResultsProps) {
  const notesByKey = usePineNotesStore((s) => s.notesByKey);
  const personalNotes = usePineNotesStore((s) => s.personalNotes);
  const personalNotesLoadFailed = usePineNotesStore((s) => s.personalNotesLoadFailed);
  const archivedEpisodes = usePineNotesStore((s) => s.archivedEpisodes);
  const episodes = usePineStore((s) => s.episodes);
  const podcasts = usePineStore((s) => s.podcasts);
  // Share Link reads feed privacy, which a listing answer can change (ADR-047): re-render then.
  usePineStore((s) => s.listedFeedsEpoch);
  const archivedKeys = useMemo(
    () => new Set(archivedEpisodes.map((item) => item.episodeKey)),
    [archivedEpisodes]
  );
  // While Text Size raises the action labels (chrome), each button takes its label's width and
  // the row wraps, so no label runs past its button. At 100% the buttons share the row as before.
  const actionsWrap = useChromeRaise() > 1;
  const actionBtnStyle = [styles.actionBtn, actionsWrap ? styles.actionBtnWrap : styles.actionBtnFill];

  return (
    <FlatList
      data={hits}
      extraData={{ notesByKey, personalNotes, personalNotesLoadFailed, archivedKeys, episodes, podcasts, actionsWrap }}
      keyExtractor={(item) => item.note.episodeKey}
      windowSize={7}
      maxToRenderPerBatch={8}
      initialNumToRender={10}
      removeClippedSubviews={Platform.OS === 'android'}
      contentContainerStyle={[styles.content, READABLE_COLUMN]}
      keyboardShouldPersistTaps="handled"
      ListHeaderComponent={
        hybridResult?.aiAnswer || allTopics.length > 0 ? (
          <View style={styles.aiWrap}>
            <AiAnswerSummary hybridResult={hybridResult} allTopics={allTopics} theme={theme} />
          </View>
        ) : undefined
      }
      ListEmptyComponent={
        <View style={styles.empty}>
          <Ionicons name="search-outline" size={34} color={theme.colors.textTertiary} />
          <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>No matching notes found</Text>
          <Text style={[styles.emptySub, { color: theme.colors.textSecondary }]}>
            Try different keywords or a broader date phrase like “last year” or “in 2025”.
          </Text>
        </View>
      }
      renderItem={({ item }) => {
        const note = item.note;
        const dateLabel = formatRelativeDate(note.publishedAt || note.listenedAt || note.createdAt);
        const storedSpruce = notesByKey[note.episodeKey];
        const hasTranscript = Boolean(storedSpruce && storedSpruce.transcript.length > 0);
        const hasMediaUrl = Boolean(note.mediaUrl && /^https?:\/\//i.test(note.mediaUrl.trim()));
        const hasLibraryEpisode = Boolean(findLibraryEpisodeForNote(note).episode);
        // Share Link reads only the note's own subscription, never a show sharing its audio.
        const ownLibrary = findOwnLibraryEpisodeForNote(note);
        const isArchivedCopy = archivedKeys.has(note.episodeKey);
        const canPlayOrDownload = hasMediaUrl || hasLibraryEpisode;
        return (
          <View
            style={[
              styles.card,
              { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
            ]}
          >
            <TouchableOpacity
              activeOpacity={0.75}
              onPress={() => router.push(`/note/${encodeURIComponent(note.id)}`)}
              accessibilityRole="button"
              accessibilityLabel={`${noteRowLabel(note.podcastTitle, note.status, note.episodeTitle)}, ${item.matchReason}`}
              style={styles.topRow}
            >
              <PodcastArtwork uri={note.artworkUrl} title={note.podcastTitle} size={52} radius={8} theme={theme} />
              <View style={styles.metaCol}>
                <Text numberOfLines={1} style={[styles.showLabel, { color: theme.colors.textSecondary }]}>
                  {note.podcastTitle}
                </Text>
                <Text numberOfLines={2} style={[styles.epTitle, { color: theme.colors.text }]}>
                  {note.episodeTitle}
                </Text>
                <View style={styles.metaLine}>
                  {dateLabel ? (
                    <Text style={[styles.dateText, PINE_TYPOGRAPHY.tabular, { color: theme.colors.textSecondary }]}>
                      {dateLabel}
                    </Text>
                  ) : null}
                  <View style={[styles.matchBadge, { backgroundColor: theme.colors.surfaceHighlight }]}>
                    <Ionicons
                      name={item.source === 'ai_rerank' ? 'sparkles' : 'search'}
                      size={11}
                      color={theme.colors.accent}
                    />
                    <Text chrome numberOfLines={1} style={[styles.matchText, { color: theme.colors.text }]}>
                      {item.matchReason}
                    </Text>
                  </View>
                </View>
              </View>
            </TouchableOpacity>

            {item.matchedQuote && !(item.clips && item.clips.length > 0) ? (
              <View
                style={[
                  styles.quoteBox,
                  { backgroundColor: theme.colors.surfaceElevated, borderLeftColor: theme.colors.accent },
                ]}
              >
                {item.bestTimestampSec !== undefined && canPlayOrDownload ? (
                  <TouchableOpacity
                    hitSlop={6}
                    accessibilityRole="button"
                    accessibilityLabel={`Play from ${formatTimestampSec(item.bestTimestampSec)}`}
                    onPress={() => onPlayOrRedownload(note, 'play', item.bestTimestampSec)}
                    style={[styles.tsPill, { backgroundColor: theme.colors.surfaceHighlight }]}
                  >
                    <Ionicons name="play" size={10} color={theme.colors.accent} />
                    <Text chrome style={[styles.tsText, PINE_TYPOGRAPHY.tabular, { color: theme.colors.text }]}>
                      {formatTimestampSec(item.bestTimestampSec)}
                    </Text>
                  </TouchableOpacity>
                ) : null}
                <Text numberOfLines={3} style={[styles.quoteText, { color: theme.colors.text }]}>
                  “{item.matchedQuote}”
                </Text>
              </View>
            ) : null}

            {item.clips && item.clips.length > 0 ? (
              <View
                style={[
                  styles.clipsBox,
                  { backgroundColor: theme.colors.surfaceElevated, borderColor: theme.colors.border },
                ]}
              >
                {item.clips.slice(0, 5).map((clip, cIdx) => {
                  const clipKey = `${note.episodeKey}:${clip.startSec}-${clip.endSec}`;
                  const isExporting = exportingClipKey === clipKey;
                  return (
                    <View
                      key={`${clipKey}-${cIdx}`}
                      style={[
                        styles.clipRow,
                        cIdx > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.separator, paddingTop: 8 },
                      ]}
                    >
                      <View style={styles.clipActions}>
                        <TouchableOpacity
                          hitSlop={6}
                          accessibilityRole="button"
                          accessibilityLabel={`Play clip from ${formatTimestampSec(clip.startSec)} to ${formatTimestampSec(clip.endSec)}`}
                          onPress={() => onPlayClip(note, clip)}
                          style={[styles.clipPlayBtn, { backgroundColor: theme.colors.accent }]}
                        >
                          <Ionicons name="play" size={11} color={theme.colors.accentText} />
                          <Text style={[styles.clipPlayText, PINE_TYPOGRAPHY.tabular, { color: theme.colors.accentText }]}>
                            {formatTimestampSec(clip.startSec)} - {formatTimestampSec(clip.endSec)}
                          </Text>
                        </TouchableOpacity>
                        <TouchableOpacity
                          hitSlop={6}
                          accessibilityRole="button"
                          accessibilityLabel={`Share clip from ${formatTimestampSec(clip.startSec)} to ${formatTimestampSec(clip.endSec)} as MP3`}
                          accessibilityState={{ disabled: isExporting, busy: isExporting }}
                          disabled={isExporting}
                          onPress={() => onShareClipMp3(note, clip)}
                          style={[styles.clipShareBtn, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
                        >
                          {isExporting ? (
                            <ActivityIndicator size={12} color={theme.colors.accent} />
                          ) : (
                            <Ionicons name="share-outline" size={13} color={theme.colors.accent} />
                          )}
                          <Text style={[styles.clipShareText, { color: theme.colors.text }]}>
                            {isExporting ? 'Trimming…' : 'Share Clip (.mp3)'}
                          </Text>
                        </TouchableOpacity>
                        {onShareClipLink &&
                        canShareClipLink({
                          note: storedSpruce ?? note,
                          personal: personalNotes[note.episodeKey],
                          personalNotesLoadFailed,
                          clip,
                          podcast: ownLibrary.podcast,
                          episode: ownLibrary.episode,
                          isArchivedCopy,
                        }) ? (
                          <TouchableOpacity
                            hitSlop={6}
                            accessibilityRole="button"
                            accessibilityLabel={`Share web link for clip from ${formatTimestampSec(clip.startSec)} to ${formatTimestampSec(clip.endSec)}`}
                            onPress={() => onShareClipLink(note, clip)}
                            style={[
                              styles.clipShareBtn,
                              { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
                            ]}
                          >
                            <Ionicons name="link-outline" size={13} color={theme.colors.accent} />
                            <Text style={[styles.clipShareText, { color: theme.colors.text }]}>
                              Share Link
                            </Text>
                          </TouchableOpacity>
                        ) : null}
                      </View>
                      {clip.quote ? (
                        <Text numberOfLines={3} style={[styles.clipQuote, { color: theme.colors.textSecondary }]}>
                          “{clip.quote}”
                        </Text>
                      ) : null}
                    </View>
                  );
                })}
              </View>
            ) : null}

            <View style={[styles.actionsRow, actionsWrap && styles.actionsRowWrap]}>
              <TouchableOpacity
                accessibilityRole="button"
                accessibilityLabel={`Open notes for ${note.episodeTitle}`}
                onPress={() => router.push(`/note/${encodeURIComponent(note.id)}`)}
                style={[actionBtnStyle, { backgroundColor: theme.colors.surfaceElevated, borderColor: theme.colors.border }]}
              >
                <Ionicons name="document-text-outline" size={14} color={theme.colors.accent} />
                <Text chrome style={[styles.actionText, { color: theme.colors.text }]}>Notes</Text>
              </TouchableOpacity>
              {hasTranscript ? (
                <TouchableOpacity
                  accessibilityRole="button"
                  accessibilityLabel={`Open transcript for ${note.episodeTitle}`}
                  onPress={() => {
                    const tParam = item.bestTimestampSec !== undefined ? `&t=${item.bestTimestampSec}` : '';
                    router.push(`/note/${encodeURIComponent(note.id)}?tab=transcript${tParam}`);
                  }}
                  style={[actionBtnStyle, { backgroundColor: theme.colors.surfaceElevated, borderColor: theme.colors.border }]}
                >
                  <Ionicons name="chatbox-ellipses-outline" size={14} color={theme.colors.accent} />
                  <Text chrome style={[styles.actionText, { color: theme.colors.text }]}>Transcript</Text>
                </TouchableOpacity>
              ) : null}
              {canPlayOrDownload ? (
                <>
                  <TouchableOpacity
                    accessibilityRole="button"
                    accessibilityLabel={`Play ${note.episodeTitle}`}
                    onPress={() => onPlayOrRedownload(note, 'play', item.bestTimestampSec)}
                    style={[actionBtnStyle, { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent }]}
                  >
                    <Ionicons name="play" size={14} color={theme.colors.accentText} />
                    <Text chrome style={[styles.actionText, { color: theme.colors.accentText, fontWeight: '700' }]}>Play</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    onPress={() => onPlayOrRedownload(note, 'download')}
                    accessibilityRole="button"
                    accessibilityLabel="Redownload MP3"
                    style={[styles.iconBtn, { backgroundColor: theme.colors.surfaceElevated, borderColor: theme.colors.border }]}
                  >
                    <Ionicons name="cloud-download-outline" size={16} color={theme.colors.accent} />
                  </TouchableOpacity>
                </>
              ) : null}
            </View>
          </View>
        );
      }}
    />
  );
}

const styles = StyleSheet.create({
  content: { paddingBottom: 40, gap: 10 },
  aiWrap: { paddingHorizontal: 14, marginBottom: 4 },
  aiCard: { padding: 12, borderRadius: 12, borderWidth: 1, gap: 8 },
  aiHeader: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  aiHeading: { fontSize: 13, fontWeight: '700', flex: 1 },
  dateChip: { paddingHorizontal: 8, paddingVertical: 2, borderRadius: 8 },
  dateChipText: { fontSize: 11, fontWeight: '600' },
  aiBody: { fontSize: 14, lineHeight: 20 },
  topicsLabel: { fontSize: 11, fontWeight: '700' },
  topicsWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  topicPill: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth },
  topicText: { fontSize: 12, fontWeight: '500' },
  card: { marginHorizontal: 14, padding: 12, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, gap: 10 },
  topRow: { flexDirection: 'row', gap: 10 },
  metaCol: { flex: 1, gap: 3 },
  showLabel: { fontSize: 12, fontWeight: '600' },
  epTitle: { fontSize: 15, fontWeight: '600' },
  metaLine: { flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
  dateText: { fontSize: 12 },
  matchBadge: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 6, paddingVertical: 2, borderRadius: 6 },
  matchText: { fontSize: 11, fontWeight: '600' },
  quoteBox: { padding: 10, borderRadius: 8, borderLeftWidth: 3, gap: 6 },
  tsPill: { alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 7, paddingVertical: 3, borderRadius: 6 },
  tsText: { fontSize: 11, fontWeight: '700' },
  quoteText: { fontSize: 13, lineHeight: 19 },
  clipsBox: { padding: 10, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, gap: 8 },
  clipRow: { gap: 6 },
  clipActions: { flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
  clipPlayBtn: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 9, paddingVertical: 5, borderRadius: 8 },
  clipPlayText: { fontSize: 12, fontWeight: '700' },
  clipShareBtn: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 9, paddingVertical: 5, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth },
  clipShareText: { fontSize: 12, fontWeight: '600' },
  clipQuote: { fontSize: 12, lineHeight: 17 },
  actionsRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  actionsRowWrap: { flexWrap: 'wrap' },
  actionBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5, minHeight: 42, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth },
  actionBtnFill: { flex: 1 },
  // No `flex` here: Yoga turns `flex: 1` into a zero basis even beside `flexBasis: 'auto'`, so
  // the buttons would never take their label's width and wrap.
  actionBtnWrap: { flexGrow: 1, flexShrink: 1, flexBasis: 'auto', paddingHorizontal: 10 },
  actionText: { fontSize: 13, fontWeight: '600' },
  iconBtn: { width: 42, minHeight: 42, alignItems: 'center', justifyContent: 'center', borderRadius: 8, borderWidth: StyleSheet.hairlineWidth },
  empty: { alignItems: 'center', paddingVertical: 48, paddingHorizontal: 24, gap: 8 },
  emptyTitle: { fontSize: 16, fontWeight: '700' },
  emptySub: { fontSize: 13, textAlign: 'center', lineHeight: 19 },
});

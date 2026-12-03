import React, { ComponentRef, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Linking,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { usePineStore } from '../../store/usePineStore';
import { usePineTheme } from '../../theme/theme';
import { TranscriptCue } from '../../models/types';
import { PodcastArtwork } from '../../components/PodcastArtwork';
import { BoostZapModal } from '../../components/BoostZapModal';
import { NotesCreditsModal } from '../../components/NotesPaywallModal';
import { SegmentedBar } from '../../components/DowncastUI';
import { fetchTranscriptCues } from '../../engine/parser/feedParser';
import {
  findActiveChapterIndex,
  findActiveTimestampIndex,
  sortChaptersByStart,
} from '../../engine/playback/chapterNavigation';
import { resolveEffectiveValueBlock } from '../../engine/v4v/value4value';
import {
  buildCaptureInputFromStoreEpisode,
  computeEpisodeKey,
  NotesApiError,
  usePineNotesStore,
} from '../../engine/notes/notesService';
import {
  formatDurationCompact,
  formatFileSize,
  formatRelativeDate,
  formatTimeMs,
  safeDecodeParam,
  tokenizeShowNotesHtml,
} from '../../engine/utils/formatters';
import {
  resolveEpisodeArtwork,
  resolvePodcastArtwork,
} from '../../engine/utils/artwork';

type DetailSection = 'notes' | 'chapters' | 'transcript' | 'bookmarks';

export default function EpisodeDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const episodeId = safeDecodeParam(id);

  const episode = usePineStore((s) => s.episodes.find((e) => e.id === episodeId));
  const isSilentStreamCache = usePineStore((s) =>
    Boolean(s.silentStreamCacheById[episodeId])
  );
  const podcast = usePineStore((s) =>
    episode ? s.podcasts.find((p) => p.id === episode.podcastId) : undefined
  );
  const settings = usePineStore((s) => s.settings);
  const playback = usePineStore((s) => s.playback);

  const playEpisode = usePineStore((s) => s.playEpisode);
  const togglePlayPause = usePineStore((s) => s.togglePlayPause);
  const seekToMs = usePineStore((s) => s.seekToMs);
  const downloadEpisode = usePineStore((s) => s.downloadEpisode);
  const deleteDownload = usePineStore((s) => s.deleteDownload);
  const deleteImportedEpisode = usePineStore((s) => s.deleteImportedEpisode);
  const cancelDownload = usePineStore((s) => s.cancelDownload);
  const toggleEpisodePlayed = usePineStore((s) => s.toggleEpisodePlayed);
  const toggleEpisodeStarred = usePineStore((s) => s.toggleEpisodeStarred);
  const addBookmark = usePineStore((s) => s.addBookmark);
  const deleteBookmark = usePineStore((s) => s.deleteBookmark);
  const loadExternalChaptersForEpisode = usePineStore(
    (s) => s.loadExternalChaptersForEpisode
  );

  const theme = usePineTheme(settings.theme);

  const [section, setSection] = useState<DetailSection>('notes');
  const [transcriptCues, setTranscriptCues] = useState<TranscriptCue[] | null>(null);
  const [loadingTranscript, setLoadingTranscript] = useState(false);
  const [transcriptError, setTranscriptError] = useState<string | null>(null);
  const [bookmarkNote, setBookmarkNote] = useState('');
  const [zapModalVisible, setZapModalVisible] = useState(false);
  const [notesCreditsVisible, setNotesCreditsVisible] = useState(false);
  const [capturingNote, setCapturingNote] = useState(false);
  const detailScrollRef = useRef<ComponentRef<typeof ScrollView> | null>(null);
  const chaptersContainerYRef = useRef(0);
  const chapterRowOffsetsRef = useRef<Record<number, number>>({});
  const userDraggingScrollRef = useRef(false);
  const scrollPausedUntilRef = useRef(0);

  const notesList = usePineNotesStore((s) => s.notes);
  const captureEpisodeNow = usePineNotesStore((s) => s.captureEpisodeNow);

  const effectiveValueBlock = useMemo(
    () => resolveEffectiveValueBlock(episode?.valueBlock, podcast?.valueBlock),
    [episode?.valueBlock, podcast?.valueBlock]
  );

  const episodeNoteKey = useMemo(
    () =>
      episode
        ? computeEpisodeKey({
            feedUrl: podcast?.feedUrl,
            guid: episode.guid,
            mediaUrl: episode.mediaUrl,
          })
        : null,
    [episode, podcast?.feedUrl]
  );

  const existingEpisodeNote = useMemo(
    () =>
      episodeNoteKey
        ? notesList.find((n) => n.episodeKey === episodeNoteKey)
        : undefined,
    [episodeNoteKey, notesList]
  );

  const handleOpenOrCaptureNote = async () => {
    if (!episode || capturingNote) return;
    if (
      existingEpisodeNote &&
      existingEpisodeNote.status !== 'pending_backfill' &&
      existingEpisodeNote.status !== 'failed'
    ) {
      router.push(`/note/${encodeURIComponent(existingEpisodeNote.episodeKey)}`);
      return;
    }
    setCapturingNote(true);
    try {
      const note = await captureEpisodeNow(
        buildCaptureInputFromStoreEpisode(episode, podcast)
      );
      router.push(`/note/${encodeURIComponent(note.episodeKey)}`);
    } catch (err) {
      if (err instanceof NotesApiError && err.code === 'INSUFFICIENT_CREDITS') {
        setNotesCreditsVisible(true);
      } else {
        Alert.alert(
          'Notes & Transcripts',
          err instanceof Error ? err.message : String(err)
        );
      }
    } finally {
      setCapturingNote(false);
    }
  };

  // Track which episode transcript key was already attempted so errors NEVER cause an infinite retry loop
  const attemptedTranscriptKeyRef = useRef<string | null>(null);
  const transcriptAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (episode?.chaptersUrl && episode.chapters.length === 0) {
      loadExternalChaptersForEpisode(episode.id).catch(() => {});
    }
  }, [episode?.id, episode?.chaptersUrl, episode?.chapters.length, loadExternalChaptersForEpisode]);

  const loadTranscript = useCallback(
    (url: string, type?: string) => {
      transcriptAbortRef.current?.abort();
      const controller = new AbortController();
      transcriptAbortRef.current = controller;
      setLoadingTranscript(true);
      setTranscriptError(null);

      fetchTranscriptCues(url, type)
        .then((cues) => {
          if (controller.signal.aborted) return;
          setTranscriptCues(cues);
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          setTranscriptError(
            err instanceof Error ? err.message : 'Failed to load transcript'
          );
        })
        .finally(() => {
          if (!controller.signal.aborted) {
            setLoadingTranscript(false);
          }
        });
    },
    []
  );

  useEffect(() => {
    const key = episode?.transcriptUrl
      ? `${episode.id}:${episode.transcriptUrl}`
      : null;
    if (section !== 'transcript' || !episode?.transcriptUrl || !key) return;
    if (attemptedTranscriptKeyRef.current === key) return;
    attemptedTranscriptKeyRef.current = key;
    loadTranscript(episode.transcriptUrl, episode.transcriptType);
  }, [section, episode?.id, episode?.transcriptUrl, episode?.transcriptType, loadTranscript]);

  useEffect(() => {
    return () => {
      transcriptAbortRef.current?.abort();
    };
  }, []);

  const showNoteSegments = useMemo(
    () =>
      tokenizeShowNotesHtml(
        episode?.descriptionHtml,
        episode?.description ?? '',
        episode?.durationMs
      ),
    [episode?.descriptionHtml, episode?.description, episode?.durationMs]
  );

  const isCurrent = Boolean(episode && playback.currentEpisodeId === episode.id);
  const effectivePositionMs = isCurrent
    ? playback.positionMs
    : (episode?.positionMs ?? 0);

  const sortedChapters = useMemo(
    () => sortChaptersByStart(episode?.chapters ?? []),
    [episode?.chapters]
  );

  const activeChapterIdx = useMemo(
    () =>
      isCurrent || effectivePositionMs > 0
        ? findActiveChapterIndex(sortedChapters, effectivePositionMs)
        : -1,
    [sortedChapters, effectivePositionMs, isCurrent]
  );

  // Auto-scroll Episode Detail ScrollView to the active chapter when viewing Chapters
  useEffect(() => {
    if (section === 'chapters') {
      scrollPausedUntilRef.current = 0;
    }
  }, [section]);

  useEffect(() => {
    if (section !== 'chapters' || activeChapterIdx < 0) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const attempt = () => {
      if (cancelled) return;
      if (userDraggingScrollRef.current) {
        timer = setTimeout(attempt, 400);
        return;
      }
      const waitMs = scrollPausedUntilRef.current - Date.now();
      if (waitMs > 0) {
        timer = setTimeout(attempt, waitMs + 50);
        return;
      }
      const rowY = chapterRowOffsetsRef.current[activeChapterIdx];
      if (typeof rowY === 'number') {
        const targetY = Math.max(0, chaptersContainerYRef.current + rowY - 120);
        detailScrollRef.current?.scrollTo({ y: targetY, animated: true });
      }
    };
    timer = setTimeout(attempt, 90);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [section, activeChapterIdx]);

  const showNoteTimestamps = useMemo(() => {
    const entries: Array<{ segIdx: number; ms: number }> = [];
    for (let i = 0; i < showNoteSegments.length; i++) {
      const seg = showNoteSegments[i];
      if (seg.type === 'timestamp' && typeof seg.ms === 'number') {
        entries.push({ segIdx: i, ms: seg.ms });
      }
    }
    return entries;
  }, [showNoteSegments]);

  const activeNoteTimestampSegIdx = useMemo(() => {
    if (!isCurrent || showNoteTimestamps.length === 0) return -1;
    const matchIdx = findActiveTimestampIndex(
      showNoteTimestamps.map((e) => e.ms),
      effectivePositionMs
    );
    return matchIdx >= 0 ? showNoteTimestamps[matchIdx].segIdx : -1;
  }, [isCurrent, showNoteTimestamps, effectivePositionMs]);

  if (!episode) {
    return (
      <View style={[styles.center, { backgroundColor: theme.colors.background }]}>
        <Text style={{ color: theme.colors.textSecondary }}>Episode not found.</Text>
      </View>
    );
  }

  const podcastArtUri = resolvePodcastArtwork(podcast);
  const artUri = resolveEpisodeArtwork(episode, podcast);

  const jumpToTimestamp = async (ms: number) => {
    try {
      if (isCurrent) {
        await seekToMs(ms);
        router.push('/player');
      } else {
        await playEpisode(episode.id, { startPositionMs: ms });
        router.push('/player');
      }
    } catch (err) {
      Alert.alert(
        'Playback Error',
        err instanceof Error ? err.message : String(err)
      );
    }
  };

  const handlePlay = () => {
    if (isCurrent) {
      togglePlayPause().catch(() => {});
    } else {
      playEpisode(episode.id)
        .then(() => router.push('/player'))
        .catch((err) =>
          Alert.alert('Playback Error', err instanceof Error ? err.message : String(err))
        );
    }
  };

  const handleAddBookmark = async () => {
    const posMs = isCurrent ? playback.positionMs : episode.positionMs;
    await addBookmark(episode.id, posMs, bookmarkNote || `Bookmark at ${formatTimeMs(posMs)}`);
    setBookmarkNote('');
  };

  return (
    <ScrollView
      ref={detailScrollRef}
      style={{ flex: 1, backgroundColor: theme.colors.background }}
      contentContainerStyle={{ paddingBottom: 40 }}
      onScrollBeginDrag={() => {
        userDraggingScrollRef.current = true;
      }}
      onScrollEndDrag={() => {
        userDraggingScrollRef.current = false;
        scrollPausedUntilRef.current = Date.now() + 4500;
      }}
      onMomentumScrollEnd={() => {
        userDraggingScrollRef.current = false;
      }}
    >
      {/* Top Episode Header */}
      <View
        style={[
          styles.headerCard,
          {
            backgroundColor: theme.colors.surfaceElevated,
            borderBottomColor: theme.colors.separator,
          },
        ]}
      >
        <View style={styles.headerTopRow}>
          <PodcastArtwork
            uri={artUri}
            fallbackUri={podcastArtUri}
            title={podcast?.title ?? episode.title}
            size={80}
            radius={10}
            theme={theme}
            isImportedMedia={podcast?.isImportedMedia}
            isVideo={episode.mediaType === 'video'}
          />
          <View style={styles.headerMetaCol}>
            {podcast ? (
              <TouchableOpacity
                onPress={() => router.push(`/podcast/${encodeURIComponent(podcast.id)}`)}
              >
                <Text style={[styles.showLink, { color: theme.colors.accent }]}>
                  {podcast.title}
                </Text>
              </TouchableOpacity>
            ) : null}
            <Text style={[styles.epTitle, { color: theme.colors.text }]}>
              {episode.title}
            </Text>
            <Text style={[styles.epMeta, { color: theme.colors.textSecondary }]}>
              {[
                formatRelativeDate(episode.pubDate),
                episode.durationMs > 0 ? formatDurationCompact(episode.durationMs) : '',
                episode.fileSizeBytes > 0 ? formatFileSize(episode.fileSizeBytes) : '',
                episode.mediaType === 'video' ? 'Video' : 'Audio',
              ]
                .filter(Boolean)
                .join(' • ')}
            </Text>
          </View>
        </View>

        {/* Action Toolbar */}
        <View style={styles.actionBar}>
          <TouchableOpacity
            onPress={handlePlay}
            style={[styles.playPrimaryBtn, { backgroundColor: theme.colors.accent }]}
          >
            <Ionicons
              name={isCurrent && playback.isPlaying ? 'pause' : 'play'}
              size={18}
              color={theme.colors.accentText}
            />
            <Text style={[styles.playPrimaryText, { color: theme.colors.accentText }]}>
              {isCurrent && playback.isPlaying
                ? 'Pause'
                : episode.positionMs > 2000 && !episode.isPlayed
                  ? `Resume (${formatTimeMs(episode.positionMs)})`
                  : 'Play Episode'}
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            onPress={() => {
              if (podcast?.isImportedMedia) {
                Alert.alert(
                  'Delete Imported File',
                  'Permanently delete this imported local file from Spruce?',
                  [
                    { text: 'Cancel', style: 'cancel' },
                    {
                      text: 'Delete',
                      style: 'destructive',
                      onPress: () =>
                        deleteImportedEpisode(episode.id)
                          .then(() => router.back())
                          .catch(() => {}),
                    },
                  ]
                );
                return;
              }
              if (
                (episode.downloadStatus === 'downloading' && !isSilentStreamCache) ||
                episode.downloadStatus === 'queued'
              ) {
                cancelDownload(episode.id);
              } else if (episode.downloadStatus === 'downloaded') {
                Alert.alert(
                  'Delete Download',
                  `Remove local media for "${episode.title}"?`,
                  [
                    { text: 'Cancel', style: 'cancel' },
                    {
                      text: 'Delete',
                      style: 'destructive',
                      onPress: () =>
                        deleteDownload(episode.id).catch((e) =>
                          Alert.alert(
                            'Delete Error',
                            e instanceof Error ? e.message : String(e)
                          )
                        ),
                    },
                  ]
                );
              } else {
                downloadEpisode(episode.id, { automatic: false }).catch((err) => {
                  const msg = err instanceof Error ? err.message : String(err);
                  if (msg.toLowerCase().includes('wi-fi')) {
                    Alert.alert('Wi-Fi Only Downloads', msg, [
                      { text: 'Cancel', style: 'cancel' },
                      {
                        text: 'Download Anyway',
                        onPress: () =>
                          downloadEpisode(episode.id, {
                            bypassWifiCheck: true,
                            automatic: false,
                          }).catch(() => {}),
                      },
                    ]);
                  } else {
                    Alert.alert('Download Error', msg);
                  }
                });
              }
            }}
            style={[
              styles.toolbarIconBtn,
              { backgroundColor: theme.colors.accentSubtle },
            ]}
          >
            <Ionicons
              name={
                episode.downloadStatus === 'downloaded'
                  ? 'trash-outline'
                  : (episode.downloadStatus === 'downloading' && !isSilentStreamCache) ||
                      episode.downloadStatus === 'queued'
                    ? 'close-circle-outline'
                    : 'cloud-download-outline'
              }
              size={20}
              color={theme.colors.accent}
            />
          </TouchableOpacity>

          <TouchableOpacity
            onPress={() => toggleEpisodeStarred(episode.id).catch(() => {})}
            style={[
              styles.toolbarIconBtn,
              { backgroundColor: theme.colors.accentSubtle },
            ]}
          >
            <Ionicons
              name={episode.isStarred ? 'star' : 'star-outline'}
              size={20}
              color={episode.isStarred ? theme.colors.starred : theme.colors.accent}
            />
          </TouchableOpacity>

          <TouchableOpacity
            onPress={() => toggleEpisodePlayed(episode.id).catch(() => {})}
            style={[
              styles.toolbarIconBtn,
              { backgroundColor: theme.colors.accentSubtle },
            ]}
          >
            <Ionicons
              name={episode.isPlayed ? 'checkmark-circle' : 'checkmark-circle-outline'}
              size={20}
              color={theme.colors.accent}
            />
          </TouchableOpacity>

          {effectiveValueBlock ? (
            <TouchableOpacity
              onPress={() => setZapModalVisible(true)}
              style={[
                styles.zapPillBtn,
                {
                  backgroundColor: 'rgba(245, 158, 11, 0.18)',
                  borderColor: 'rgba(245, 158, 11, 0.45)',
                },
              ]}
              accessibilityLabel="Episode Zap via Lightning"
            >
              <Ionicons name="flash" size={16} color="#F59E0B" />
              <Text style={styles.zapPillText}>Zap</Text>
            </TouchableOpacity>
          ) : null}

          <TouchableOpacity
            onPress={() => {
              handleOpenOrCaptureNote().catch(() => {});
            }}
            disabled={capturingNote}
            style={[
              styles.toolbarIconBtn,
              {
                backgroundColor:
                  existingEpisodeNote?.status === 'ready'
                    ? theme.colors.accent
                    : theme.colors.accentSubtle,
              },
            ]}
            accessibilityLabel="Notes and Transcripts"
          >
            {capturingNote ? (
              <ActivityIndicator size="small" color={theme.colors.accent} />
            ) : (
              <Ionicons
                name={
                  existingEpisodeNote?.status === 'ready'
                    ? 'document-text'
                    : 'document-text-outline'
                }
                size={20}
                color={
                  existingEpisodeNote?.status === 'ready'
                    ? theme.colors.accentText
                    : theme.colors.accent
                }
              />
            )}
          </TouchableOpacity>

          <TouchableOpacity
            onPress={() =>
              Share.share({
                title: episode.title,
                message: `${episode.title}\n${episode.link || episode.mediaUrl}`,
              }).catch(() => {})
            }
            style={[
              styles.toolbarIconBtn,
              { backgroundColor: theme.colors.accentSubtle },
            ]}
          >
            <Ionicons name="share-outline" size={20} color={theme.colors.accent} />
          </TouchableOpacity>
        </View>
      </View>

      {/* Content Tabs: Show Notes | Chapters | Transcript | Bookmarks */}
      <View style={styles.segmentWrap}>
        <SegmentedBar<DetailSection>
          value={section}
          onChange={setSection}
          theme={theme}
          options={[
            { value: 'notes', label: 'Notes' },
            { value: 'chapters', label: `Chapters (${episode.chapters.length})` },
            { value: 'transcript', label: 'Transcript' },
            { value: 'bookmarks', label: `Marks (${episode.bookmarks.length})` },
          ]}
        />
      </View>

      {section === 'notes' ? (
        <View style={styles.bodyPad}>
          {showNoteSegments.length === 0 ? (
            <Text style={{ color: theme.colors.textSecondary }}>
              No show notes available for this episode.
            </Text>
          ) : (
            <Text style={[styles.notesText, { color: theme.colors.text }]}>
              {showNoteSegments.map((seg, i) => {
                if (seg.type === 'url') {
                  const targetUrl = seg.href || seg.value;
                  return (
                    <Text
                      key={i}
                      onPress={() => Linking.openURL(targetUrl).catch(() => {})}
                      style={{ color: theme.colors.accent, textDecorationLine: 'underline' }}
                    >
                      {seg.value}
                    </Text>
                  );
                }
                if (seg.type === 'timestamp' && seg.ms !== undefined) {
                  const isActiveTs = i === activeNoteTimestampSegIdx;
                  return (
                    <Text
                      key={i}
                      onPress={() => jumpToTimestamp(seg.ms!)}
                      style={{
                        color: theme.colors.accent,
                        fontWeight: '700',
                        ...(isActiveTs
                          ? { backgroundColor: theme.colors.accentSubtle }
                          : {}),
                      }}
                    >
                      {isActiveTs ? `▸ ${seg.value}` : seg.value}
                    </Text>
                  );
                }
                return <Text key={i}>{seg.value}</Text>;
              })}
            </Text>
          )}
        </View>
      ) : null}

      {section === 'chapters' ? (
        <View
          onLayout={(e) => {
            chaptersContainerYRef.current = e.nativeEvent.layout.y;
          }}
        >
          {sortedChapters.length === 0 ? (
            <View style={styles.emptyTab}>
              <Ionicons name="list-outline" size={28} color={theme.colors.textTertiary} />
              <Text style={{ color: theme.colors.textSecondary, marginTop: 8 }}>
                No embedded or timestamped chapters found for this episode.
              </Text>
            </View>
          ) : (
            sortedChapters.map((ch, idx) => {
              const isActive = idx === activeChapterIdx;
              return (
                <TouchableOpacity
                  key={`${ch.id}_${idx}`}
                  onLayout={(e) => {
                    chapterRowOffsetsRef.current[idx] = e.nativeEvent.layout.y;
                  }}
                  onPress={() => jumpToTimestamp(ch.startMs)}
                  style={[
                    styles.chapterRow,
                    {
                      borderBottomColor: theme.colors.separator,
                      backgroundColor: isActive
                        ? theme.colors.accentSubtle
                        : 'transparent',
                      borderLeftWidth: 3,
                      borderLeftColor: isActive ? theme.colors.accent : 'transparent',
                      paddingLeft: 13,
                    },
                  ]}
                  accessibilityRole="button"
                  accessibilityState={{ selected: isActive }}
                >
                  <View style={{ width: 22, alignItems: 'center', justifyContent: 'center' }}>
                    {isActive ? (
                      <Ionicons
                        name={isCurrent && playback.isPlaying ? 'volume-high' : 'play'}
                        size={15}
                        color={theme.colors.accent}
                      />
                    ) : (
                      <Text
                        style={[
                          styles.chapterNum,
                          {
                            color: theme.colors.textTertiary,
                            fontVariant: ['tabular-nums'],
                          },
                        ]}
                      >
                        {idx + 1}
                      </Text>
                    )}
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text
                      style={[
                        styles.chapterTitle,
                        {
                          color: isActive ? theme.colors.accent : theme.colors.text,
                          fontWeight: isActive ? '700' : '500',
                        },
                      ]}
                    >
                      {ch.title}
                    </Text>
                    {ch.href ? (
                      <TouchableOpacity
                        onPress={(e) => {
                          e.stopPropagation();
                          Linking.openURL(ch.href!).catch(() => {});
                        }}
                      >
                        <Text
                          numberOfLines={1}
                          style={{
                            color: theme.colors.accent,
                            fontSize: 12,
                            marginTop: 2,
                            textDecorationLine: 'underline',
                          }}
                        >
                          {ch.href}
                        </Text>
                      </TouchableOpacity>
                    ) : null}
                  </View>
                  <Text
                    style={[
                      styles.chapterTime,
                      {
                        color: isActive
                          ? theme.colors.accent
                          : theme.colors.textSecondary,
                      },
                    ]}
                  >
                    {formatTimeMs(ch.startMs)}
                  </Text>
                </TouchableOpacity>
              );
            })
          )}
        </View>
      ) : null}

      {section === 'transcript' ? (
        <View style={styles.bodyPad}>
          {!episode.transcriptUrl ? (
            <View style={styles.emptyTab}>
              <Ionicons
                name="chatbox-ellipses-outline"
                size={28}
                color={theme.colors.textTertiary}
              />
              <Text
                style={{
                  color: theme.colors.textSecondary,
                  marginTop: 8,
                  textAlign: 'center',
                }}
              >
                This episode feed does not include a Podcasting 2.0 transcript tag.
              </Text>
              <TouchableOpacity
                onPress={() => {
                  handleOpenOrCaptureNote().catch(() => {});
                }}
                disabled={capturingNote}
                style={[
                  styles.notesBridgeBtn,
                  { backgroundColor: theme.colors.accentSubtle, borderColor: theme.colors.accent },
                ]}
              >
                <Ionicons
                  name="document-text-outline"
                  size={16}
                  color={theme.colors.accent}
                />
                <Text style={{ color: theme.colors.accent, fontWeight: '700', fontSize: 13 }}>
                  {existingEpisodeNote?.status === 'ready'
                    ? 'Open in Notes & Transcripts →'
                    : 'Generate in Notes & Transcripts'}
                </Text>
              </TouchableOpacity>
            </View>
          ) : loadingTranscript ? (
            <View style={styles.emptyTab}>
              <ActivityIndicator color={theme.colors.accent} />
              <Text style={{ color: theme.colors.textSecondary, marginTop: 8 }}>
                Loading Podcasting 2.0 transcript…
              </Text>
            </View>
          ) : transcriptError ? (
            <View style={styles.emptyTab}>
              <Text style={{ color: theme.colors.destructive, textAlign: 'center' }}>
                {transcriptError}
              </Text>
              <TouchableOpacity
                onPress={() => {
                  if (episode.transcriptUrl) {
                    loadTranscript(episode.transcriptUrl, episode.transcriptType);
                  }
                }}
                style={[
                  styles.bookmarkAddBtn,
                  {
                    backgroundColor: theme.colors.accent,
                    marginTop: 12,
                    paddingVertical: 9,
                  },
                ]}
              >
                <Text style={{ color: theme.colors.accentText, fontWeight: '700' }}>
                  Retry Transcript
                </Text>
              </TouchableOpacity>
            </View>
          ) : (
            (transcriptCues ?? []).map((cue, idx) => (
              <TouchableOpacity
                key={idx}
                onPress={() => jumpToTimestamp(cue.startMs)}
                style={[
                  styles.cueRow,
                  { borderBottomColor: theme.colors.separator },
                ]}
              >
                <View style={styles.cueHeader}>
                  <Text style={{ color: theme.colors.accent, fontSize: 11.5, fontWeight: '700' }}>
                    {formatTimeMs(cue.startMs)}
                  </Text>
                  {cue.speaker ? (
                    <Text style={{ color: theme.colors.textSecondary, fontSize: 12, fontWeight: '600' }}>
                      {cue.speaker}
                    </Text>
                  ) : null}
                </View>
                <Text style={{ color: theme.colors.text, fontSize: 14, lineHeight: 20 }}>
                  {cue.text}
                </Text>
              </TouchableOpacity>
            ))
          )}
        </View>
      ) : null}

      {section === 'bookmarks' ? (
        <View style={styles.bodyPad}>
          <View style={styles.bookmarkComposer}>
            <TextInput
              value={bookmarkNote}
              onChangeText={setBookmarkNote}
              placeholder={`Add note at ${formatTimeMs(isCurrent ? playback.positionMs : episode.positionMs)}…`}
              placeholderTextColor={theme.colors.textTertiary}
              style={[
                styles.bookmarkInput,
                {
                  color: theme.colors.text,
                  backgroundColor: theme.colors.surfaceElevated,
                  borderColor: theme.colors.border,
                },
              ]}
            />
            <TouchableOpacity
              onPress={handleAddBookmark}
              style={[styles.bookmarkAddBtn, { backgroundColor: theme.colors.accent }]}
            >
              <Text style={{ color: theme.colors.accentText, fontWeight: '700' }}>
                Save
              </Text>
            </TouchableOpacity>
          </View>

          {episode.bookmarks.length > 0 ? (
            <TouchableOpacity
              onPress={() => {
                handleOpenOrCaptureNote().catch(() => {});
              }}
              disabled={capturingNote}
              style={[
                styles.bookmarkNotesCard,
                {
                  backgroundColor: theme.colors.accentSubtle,
                  borderColor: theme.colors.accent,
                },
              ]}
            >
              <Ionicons
                name="document-text-outline"
                size={16}
                color={theme.colors.accent}
              />
              <Text
                numberOfLines={1}
                style={{
                  color: theme.colors.accent,
                  fontWeight: '700',
                  fontSize: 13,
                  flex: 1,
                }}
              >
                {existingEpisodeNote?.status === 'ready'
                  ? 'View Bookmarks in Notes & Transcripts →'
                  : 'Correlate Bookmarks in Notes & Transcripts →'}
              </Text>
            </TouchableOpacity>
          ) : null}

          {episode.bookmarks.length === 0 ? (
            <View style={styles.emptyTab}>
              <Ionicons name="bookmark-outline" size={28} color={theme.colors.textTertiary} />
              <Text style={{ color: theme.colors.textSecondary, marginTop: 8 }}>
                Save timestamped bookmarks to revisit memorable quotes.
              </Text>
            </View>
          ) : (
            episode.bookmarks.map((bm) => (
              <View
                key={bm.id}
                style={[
                  styles.chapterRow,
                  { borderBottomColor: theme.colors.separator, paddingHorizontal: 0 },
                ]}
              >
                <TouchableOpacity
                  onPress={() => jumpToTimestamp(bm.positionMs)}
                  style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10 }}
                >
                  <Text style={[styles.chapterTime, { color: theme.colors.accent }]}>
                    {formatTimeMs(bm.positionMs)}
                  </Text>
                  <Text style={{ color: theme.colors.text, flex: 1, fontSize: 14 }}>
                    {bm.note}
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={() => deleteBookmark(episode.id, bm.id).catch(() => {})}
                  hitSlop={8}
                >
                  <Ionicons name="trash-outline" size={18} color={theme.colors.destructive} />
                </TouchableOpacity>
              </View>
            ))
          )}
        </View>
      ) : null}

      {effectiveValueBlock ? (
        <BoostZapModal
          visible={zapModalVisible}
          onClose={() => setZapModalVisible(false)}
          valueBlock={effectiveValueBlock}
          podcastTitle={podcast?.title ?? 'Spruce'}
          feedUrl={podcast?.feedUrl ?? ''}
          episodeTitle={episode.title}
          episodeGuid={episode.guid}
          positionMs={isCurrent ? playback.positionMs : episode.positionMs}
          zapTarget="episode"
          theme={theme}
        />
      ) : null}
      <NotesCreditsModal
        visible={notesCreditsVisible}
        theme={theme}
        onClose={() => setNotesCreditsVisible(false)}
        onTopupCompleted={() => {
          setNotesCreditsVisible(false);
          handleOpenOrCaptureNote().catch(() => {});
        }}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  headerCard: {
    padding: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTopRow: { flexDirection: 'row' },
  headerMetaCol: { flex: 1, marginLeft: 12 },
  showLink: { fontSize: 13, fontWeight: '600', marginBottom: 3 },
  epTitle: { fontSize: 16.5, fontWeight: '700', lineHeight: 21 },
  epMeta: { fontSize: 12, marginTop: 5 },
  actionBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 14,
  },
  playPrimaryBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    height: 38,
    borderRadius: 9,
  },
  playPrimaryText: { fontSize: 14, fontWeight: '700' },
  toolbarIconBtn: {
    width: 38,
    height: 38,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  zapPillBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    height: 38,
    paddingHorizontal: 11,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
  },
  zapPillText: {
    color: '#F59E0B',
    fontSize: 13.5,
    fontWeight: '700',
  },
  segmentWrap: {
    paddingHorizontal: 14,
    paddingTop: 12,
    paddingBottom: 6,
  },
  bodyPad: { paddingHorizontal: 16, paddingTop: 10 },
  notesText: { fontSize: 14.5, lineHeight: 22 },
  emptyTab: { alignItems: 'center', paddingVertical: 36, paddingHorizontal: 20 },
  chapterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  chapterNum: { width: 22, fontSize: 12, fontWeight: '600', textAlign: 'center' },
  chapterTitle: { fontSize: 14.5, fontWeight: '500' },
  chapterTime: { fontSize: 13, fontWeight: '700', fontVariant: ['tabular-nums'] },
  cueRow: {
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  cueHeader: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 3 },
  bookmarkComposer: { flexDirection: 'row', gap: 8, marginBottom: 12 },
  bookmarkInput: {
    flex: 1,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 8,
    paddingHorizontal: 10,
    height: 38,
    fontSize: 14,
  },
  bookmarkAddBtn: {
    paddingHorizontal: 16,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  bookmarkNotesCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    marginBottom: 10,
  },
  notesBridgeBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 14,
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
  },
});

import React from 'react';
import { ActivityIndicator, StyleSheet, TouchableOpacity, View } from 'react-native';
import { Text } from '../ScaledText';
import { Ionicons } from '@expo/vector-icons';
import { Episode } from '../../models/types';
import { usePineStore } from '../../store/usePineStore';
import { PINE_TYPOGRAPHY, PineTheme } from '../../theme/theme';
import { DownloadProgressRing } from '../DowncastUI';
import { PodcastArtwork } from '../PodcastArtwork';
import { ArchivedEpisodeItem, daysUntil, formatArchiveSize } from '../../engine/notes/notesService';
import { ArchiveShow } from '../../engine/notes/archiveShows';
import { formatRelativeDate } from '../../engine/utils/formatters';
import { cancelArchiveDownload, requestArchiveDownload, useArchiveDownloads } from './archiveDownload';

const ARTWORK_SIZE = 34;
const ICON_SIZE = 24;
const PERCENT = 100;

/** An archived copy in grace can't be streamed or downloaded until credits are added. */
function graceStatus(item: ArchivedEpisodeItem): string {
  if (!item.graceUntilMs) return 'Add credits to stream or download';
  const graceDays = daysUntil(item.graceUntilMs);
  return `Add credits to stream or download • Deleted in ${graceDays} day${graceDays === 1 ? '' : 's'} without them`;
}

function describeArchivedItem(item: ArchivedEpisodeItem, withShowTitle: boolean): string {
  const status = item.status === 'grace' ? graceStatus(item) : item.isShared ? 'Half price' : undefined;
  const lead = withShowTitle ? item.podcastTitle : `Archived ${formatRelativeDate(item.archivedAtMs)}`;
  return [lead, formatArchiveSize(item.bytes), status].filter(Boolean).join(' • ');
}

/** Download, its progress (tap to cancel), or a Downloaded mark when the library has the file. */
function DownloadControl({
  item,
  show,
  title,
  libraryEpisode,
  theme,
}: {
  item: ArchivedEpisodeItem;
  show: ArchiveShow;
  title: string;
  libraryEpisode?: Episode;
  theme: PineTheme;
}) {
  const archiveProgress = useArchiveDownloads((s) => s.progressByKey[item.episodeKey]);
  const libraryProgress = usePineStore((s) =>
    libraryEpisode ? s.downloadProgressById[libraryEpisode.id] : undefined
  );
  const status = libraryEpisode?.downloadStatus;
  if (archiveProgress === undefined && status === 'downloaded') {
    return (
      <View style={styles.sideBtn} accessible accessibilityLabel={`${title} is downloaded`}>
        <Ionicons name="checkmark-circle" size={ICON_SIZE} color={theme.colors.downloadedBadge} />
      </View>
    );
  }
  const busyInLibrary = status === 'downloading' || status === 'queued';
  if (archiveProgress !== undefined || busyInLibrary) {
    const progress = archiveProgress ?? libraryProgress ?? 0;
    const percent = `${Math.round(progress * PERCENT)}%`;
    // A download the library started is cancelled from Downloads, not here.
    const cancellable = archiveProgress !== undefined;
    return (
      <TouchableOpacity
        style={styles.sideBtn}
        onPress={() => cancelArchiveDownload(item.episodeKey)}
        disabled={!cancellable}
        accessibilityRole="button"
        accessibilityLabel={cancellable ? `Cancel download of ${title}, ${percent}` : `Downloading ${title}, ${percent}`}
        accessibilityState={{ disabled: !cancellable, busy: true }}
      >
        <DownloadProgressRing progress={progress} size={ICON_SIZE} theme={theme} />
      </TouchableOpacity>
    );
  }
  return (
    <TouchableOpacity
      style={styles.sideBtn}
      onPress={() => requestArchiveDownload(item, show)}
      accessibilityRole="button"
      accessibilityLabel={`Download ${title} as an unplayed episode`}
    >
      <Ionicons name="arrow-down-circle-outline" size={ICON_SIZE} color={theme.colors.accent} />
    </TouchableOpacity>
  );
}

export interface ArchivedEpisodeRowProps {
  item: ArchivedEpisodeItem;
  show: ArchiveShow;
  /** The library episode holding this copy, when there is one. */
  libraryEpisode?: Episode;
  /** Recently Archived mixes shows, so it shows each show's artwork and name. */
  withShowTitle: boolean;
  isLoading: boolean;
  isPlayingNow: boolean;
  isLast: boolean;
  theme: PineTheme;
  onPlay: (item: ArchivedEpisodeItem) => void;
  onDelete: (item: ArchivedEpisodeItem, title: string) => void;
}

/** One archived episode: tap to play or pause, download it back, or delete it. */
export const ArchivedEpisodeRow = React.memo(function ArchivedEpisodeRow(props: ArchivedEpisodeRowProps) {
  const { item, withShowTitle, isLoading, isPlayingNow, isLast, theme } = props;
  const title = item.episodeTitle || 'Episode';
  return (
    <View
      style={[
        styles.row,
        { backgroundColor: theme.colors.surface },
        !isLast && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.separator },
      ]}
    >
      <TouchableOpacity
        style={styles.playArea}
        activeOpacity={0.65}
        onPress={() => props.onPlay(item)}
        disabled={isLoading}
        accessibilityRole="button"
        accessibilityLabel={`${isPlayingNow ? 'Pause' : 'Play'} ${title}. ${describeArchivedItem(item, true)}`}
        accessibilityState={{ busy: isLoading, disabled: isLoading }}
      >
        {withShowTitle ? (
          <PodcastArtwork
            uri={item.artworkUrl ?? props.show.artworkUrl}
            title={item.podcastTitle ?? title}
            size={ARTWORK_SIZE}
            radius={7}
            theme={theme}
          />
        ) : null}
        <View style={styles.textCol}>
          <Text numberOfLines={2} style={[styles.title, { color: theme.colors.text }]}>
            {title}
          </Text>
          <Text numberOfLines={2} style={[styles.subtitle, { color: theme.colors.textSecondary }]}>
            {describeArchivedItem(item, withShowTitle)}
          </Text>
        </View>
        {isLoading ? (
          <ActivityIndicator size="small" />
        ) : (
          <Ionicons
            name={isPlayingNow ? 'pause-circle-outline' : 'play-circle-outline'}
            size={26}
            color={theme.colors.accent}
          />
        )}
      </TouchableOpacity>
      <DownloadControl
        item={item}
        show={props.show}
        title={title}
        libraryEpisode={props.libraryEpisode}
        theme={theme}
      />
      <TouchableOpacity
        style={[styles.sideBtn, styles.deleteBtn]}
        onPress={() => props.onDelete(item, title)}
        accessibilityRole="button"
        accessibilityLabel={`Delete ${title} from your Archive`}
      >
        <Ionicons name="trash-outline" size={20} color={theme.colors.destructive} />
      </TouchableOpacity>
    </View>
  );
});

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: 16,
    minHeight: 56,
  },
  playArea: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 10,
  },
  textCol: { flex: 1 },
  title: { ...PINE_TYPOGRAPHY.rowTitle },
  subtitle: { fontSize: 13, marginTop: 2, lineHeight: 17 },
  sideBtn: {
    minWidth: 44,
    minHeight: 44,
    paddingLeft: 10,
    alignSelf: 'stretch',
    alignItems: 'center',
    justifyContent: 'center',
  },
  deleteBtn: { paddingRight: 16 },
});

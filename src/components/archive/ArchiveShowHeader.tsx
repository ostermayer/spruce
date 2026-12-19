import React from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { Text } from '../ScaledText';
import { Ionicons } from '@expo/vector-icons';
import { PINE_TYPOGRAPHY, PineTheme } from '../../theme/theme';
import { PodcastArtwork } from '../PodcastArtwork';
import { formatArchiveSize } from '../../engine/notes/notesService';
import { ArchiveShow } from '../../engine/notes/archiveShows';

const ARTWORK_SIZE = 44;

/** "12 episodes • 1.2 GB", or "3 of 12 episodes • 1.2 GB" while a search narrows the show. */
export function describeArchiveShow(show: ArchiveShow, matchCount: number): string {
  const total = show.episodes.length;
  const count =
    matchCount < total
      ? `${matchCount} of ${total} episodes`
      : `${total} episode${total === 1 ? '' : 's'}`;
  return `${count} • ${formatArchiveSize(show.totalBytes)}`;
}

interface ArchiveShowHeaderProps {
  show: ArchiveShow;
  matchCount: number;
  expanded: boolean;
  theme: PineTheme;
  onToggle: (key: string) => void;
  onMore: (show: ArchiveShow) => void;
}

/** A show in the Archive: tap to open or close its episodes; the menu holds show actions. */
export const ArchiveShowHeader = React.memo(function ArchiveShowHeader({
  show,
  matchCount,
  expanded,
  theme,
  onToggle,
  onMore,
}: ArchiveShowHeaderProps) {
  const summary = describeArchiveShow(show, matchCount);
  return (
    <View
      style={[
        styles.header,
        { backgroundColor: theme.colors.surface, borderBottomColor: theme.colors.separator },
      ]}
    >
      <TouchableOpacity
        style={styles.toggleArea}
        activeOpacity={0.65}
        onPress={() => onToggle(show.key)}
        accessibilityRole="button"
        accessibilityLabel={`${show.title}, ${summary}`}
        accessibilityHint={expanded ? 'Hides its episodes' : 'Shows its episodes'}
        accessibilityState={{ expanded }}
      >
        <PodcastArtwork uri={show.artworkUrl} title={show.title} size={ARTWORK_SIZE} radius={8} theme={theme} />
        <View style={styles.textCol}>
          <Text numberOfLines={2} style={[styles.title, { color: theme.colors.text }]}>
            {show.title}
          </Text>
          <Text numberOfLines={1} style={[styles.summary, { color: theme.colors.textSecondary }]}>
            {summary}
          </Text>
        </View>
        <Ionicons
          name={expanded ? 'chevron-down' : 'chevron-forward'}
          size={18}
          color={theme.colors.textTertiary}
        />
      </TouchableOpacity>
      <TouchableOpacity
        style={styles.moreBtn}
        onPress={() => onMore(show)}
        accessibilityRole="button"
        accessibilityLabel={`More actions for ${show.title}`}
      >
        <Ionicons name="ellipsis-horizontal-circle" size={24} color={theme.colors.accent} />
      </TouchableOpacity>
    </View>
  );
});

const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: 16,
    minHeight: 64,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  toggleArea: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 10,
  },
  textCol: { flex: 1 },
  title: { ...PINE_TYPOGRAPHY.rowTitle, fontWeight: '600' },
  summary: { fontSize: 13, marginTop: 2, ...PINE_TYPOGRAPHY.tabular },
  moreBtn: {
    minWidth: 44,
    minHeight: 44,
    paddingHorizontal: 14,
    alignSelf: 'stretch',
    alignItems: 'center',
    justifyContent: 'center',
  },
});

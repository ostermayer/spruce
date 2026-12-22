import React from 'react';
import { ActivityIndicator, StyleSheet, TouchableOpacity, View } from 'react-native';
import { Text } from './ScaledText';
import { DirectoryPodcast } from '../models/types';
import { PineTheme } from '../theme/theme';
import { showPreviewMeta, subscribeButtonLabel } from '../engine/utils/uiLabels';
import { PodcastArtwork } from './PodcastArtwork';

const ARTWORK_SIZE = 88;

export function ShowPreviewHeader({ show, theme }: { show: DirectoryPodcast; theme: PineTheme }) {
  const meta = showPreviewMeta(show.genres, show.episodeCount);
  return (
    <View style={[styles.header, { borderBottomColor: theme.colors.separator }]}>
      <PodcastArtwork
        uri={show.artworkUrl}
        title={show.title}
        size={ARTWORK_SIZE}
        radius={10}
        theme={theme}
        isVideo={show.hasVideo}
      />
      <View style={styles.headerText}>
        <Text
          accessibilityRole="header"
          numberOfLines={3}
          style={[styles.title, { color: theme.colors.text }]}
        >
          {show.title}
        </Text>
        {show.author ? (
          <Text numberOfLines={2} style={[styles.author, { color: theme.colors.textSecondary }]}>
            {show.author}
          </Text>
        ) : null}
        {meta ? (
          <Text numberOfLines={2} style={[styles.meta, { color: theme.colors.textTertiary }]}>
            {meta}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

export function AddShowButton({
  title,
  subscribed,
  busy,
  onPress,
  theme,
}: {
  title: string;
  subscribed: boolean;
  busy: boolean;
  onPress: () => void;
  theme: PineTheme;
}) {
  return (
    <TouchableOpacity
      onPress={onPress}
      disabled={busy}
      accessibilityRole="button"
      accessibilityLabel={subscribeButtonLabel(title, subscribed)}
      accessibilityHint={subscribed ? 'Opens the show' : undefined}
      accessibilityState={{ disabled: busy, busy }}
      style={[
        styles.addBtn,
        { backgroundColor: subscribed ? theme.colors.accentSubtle : theme.colors.accent },
      ]}
    >
      {busy ? (
        <ActivityIndicator
          size="small"
          color={subscribed ? theme.colors.accent : theme.colors.accentText}
        />
      ) : (
        <Text
          chrome
          style={[
            styles.addText,
            { color: subscribed ? theme.colors.accent : theme.colors.accentText },
          ]}
        >
          {subscribed ? 'Added ✓' : '+ Add'}
        </Text>
      )}
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingHorizontal: 18,
    paddingVertical: 14,
    gap: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerText: { flex: 1 },
  title: { fontSize: 17, fontWeight: '600' },
  author: { fontSize: 14, marginTop: 3 },
  meta: { fontSize: 12.5, marginTop: 4 },
  addBtn: {
    marginHorizontal: 18,
    marginTop: 14,
    minHeight: 44,
    paddingVertical: 10,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  addText: { fontSize: 15, fontWeight: '700' },
});

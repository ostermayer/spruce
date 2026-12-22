import React, { useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  Alert,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  View,
} from 'react-native';
import { Text } from '../../components/ScaledText';
import { router, useIsFocused, useNavigation } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { selectPodcastsById, usePineStore } from '../../store/usePineStore';
import { useFocusGatedStore } from '../../components/focusGatedStore';
import { PINE_TYPOGRAPHY, PineTheme, usePineTheme } from '../../theme/theme';
import { Playlist } from '../../models/types';
import { evaluatePlaylistSummary } from '../../engine/playlists/smartPlaylistEngine';
import {
  isInitialLaunchPushPending,
  schedulePostLaunchWarm,
  shouldEvaluateLaunchDeferredScreen,
  subscribeInitialLaunchPushPending,
} from '../../engine/navigation/launchRoute';
import { formatDurationCompact } from '../../engine/utils/formatters';
import { emptyPlaylistsToggleLabel } from '../../engine/utils/uiLabels';
import { useHorizontalSafeArea } from '../../components/safeLayout';

const EMPTY_PLAYLIST_STATS = new Map<string, { count: number; totalRemainingMs: number }>();
const EMPTY_PLAYLISTS: Playlist[] = [];

/**
 * Exact Downcast `Playlists` Tab:
 *  - Header: Left "Edit" / "Done", Center "Playlists"
 *  - Top centered accent link: "Create New Playlist"
 *  - Grouped section "PLAYABLE" with rows: Title + "26 episodes: 43h 26m Left" + chevron
 *  - Centered footer: "Show N empty playlists" / "Hide empty playlists", else "N Playlists"
 */
export default function PlaylistsTabScreen() {
  const navigation = useNavigation();
  const isFocused = useIsFocused();
  const launchPushPending = useSyncExternalStore(
    subscribeInitialLaunchPushPending,
    isInitialLaunchPushPending,
    isInitialLaunchPushPending
  );
  const playlists = useFocusGatedStore(isFocused, (s) => s.playlists);
  const episodes = useFocusGatedStore(isFocused, (s) => s.episodes);
  const podcasts = useFocusGatedStore(isFocused, (s) => s.podcasts);
  const deletePlaylist = usePineStore((s) => s.deletePlaylist);
  const reorderPlaylists = usePineStore((s) => s.reorderPlaylists);

  const theme = usePineTheme();
  const sidePadding = useHorizontalSafeArea();
  const [editMode, setEditMode] = useState(false);
  const [showEmpty, setShowEmpty] = useState(false);
  // Skip the first all-playlists scan while cold-launch routing is about to cover this tab
  // with the default playlist screen; once launch settles, warm once in the background so an
  // iOS interactive swipe-back never reveals an empty screen.
  const [hasEvaluated, setHasEvaluated] = useState(() => !isInitialLaunchPushPending());
  const shouldEvaluate = shouldEvaluateLaunchDeferredScreen({
    launchPushPending,
    isFocused,
    hasEvaluated,
  });
  if (!hasEvaluated && shouldEvaluate) {
    setHasEvaluated(true);
  }

  useEffect(() => {
    return schedulePostLaunchWarm(
      { launchPushPending, hasEvaluated },
      () => setHasEvaluated(true)
    );
  }, [launchPushPending, hasEvaluated]);

  const podcastsById = useMemo(() => selectPodcastsById(podcasts), [podcasts]);

  const orderedPlaylists = useMemo(
    () => [...playlists].sort((a, b) => a.displayOrder - b.displayOrder),
    [playlists]
  );

  const { playable, empty, statsById } = useMemo(() => {
    if (!shouldEvaluate) {
      return {
        playable: EMPTY_PLAYLISTS,
        empty: EMPTY_PLAYLISTS,
        statsById: EMPTY_PLAYLIST_STATS,
      };
    }
    const map = new Map<string, { count: number; totalRemainingMs: number }>();
    const playList: Playlist[] = [];
    const emptyList: Playlist[] = [];

    for (const pl of orderedPlaylists) {
      const summary = evaluatePlaylistSummary(pl, episodes, podcastsById);
      map.set(pl.id, summary);
      if (summary.count > 0) {
        playList.push(pl);
      } else {
        emptyList.push(pl);
      }
    }
    return { playable: playList, empty: emptyList, statsById: map };
  }, [shouldEvaluate, orderedPlaylists, episodes, podcastsById]);

  useLayoutEffect(() => {
    navigation.setOptions({
      title: 'Playlists',
      headerLeft: () => (
        <TouchableOpacity
          onPress={() => setEditMode((v) => !v)}
          style={styles.headerBtnLeft}
          accessibilityRole="button"
        >
          <Text
            chrome
            style={[
              styles.headerActionText,
              {
                color: editMode ? theme.colors.text : theme.colors.textSecondary,
                fontWeight: editMode ? '600' : '400',
              },
            ]}
          >
            {editMode ? 'Done' : 'Edit'}
          </Text>
        </TouchableOpacity>
      ),
      headerRight: () => null,
    });
  }, [navigation, editMode, theme]);

  const handleMove = (sectionList: Playlist[], sectionIdx: number, delta: number) => {
    const nextSectionIdx = sectionIdx + delta;
    if (sectionIdx < 0 || nextSectionIdx < 0 || nextSectionIdx >= sectionList.length) {
      return;
    }
    const aId = sectionList[sectionIdx].id;
    const bId = sectionList[nextSectionIdx].id;
    const ids = orderedPlaylists.map((p) => p.id);
    const posA = ids.indexOf(aId);
    const posB = ids.indexOf(bId);
    if (posA === -1 || posB === -1) return;
    ids.splice(posA, 1);
    ids.splice(posB, 0, aId);
    reorderPlaylists(ids).catch(() => {});
  };

  const handleDelete = (pl: Playlist) => {
    Alert.alert('Delete Playlist', `Delete "${pl.name}"? Episodes will not be deleted.`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: () => deletePlaylist(pl.id).catch(() => {}),
      },
    ]);
  };

  const renderPlaylistRow = (
    item: Playlist,
    sectionList: Playlist[],
    sectionIdx: number,
    isLast: boolean
  ) => {
    const st = statsById.get(item.id) ?? { count: 0, totalRemainingMs: 0 };
    const durationStr =
      st.totalRemainingMs > 0 ? `${formatDurationCompact(st.totalRemainingMs)} Left` : '';
    const subline =
      st.count === 0
        ? 'No episodes'
        : `${st.count} episode${st.count === 1 ? '' : 's'}${durationStr ? `: ${durationStr}` : ''}`;

    return (
      <TouchableOpacity
        key={item.id}
        activeOpacity={editMode ? 1 : 0.65}
        // In edit mode the row has no action, so VoiceOver must reach its nested buttons.
        accessible={!editMode}
        accessibilityRole="button"
        onPress={() => {
          if (!editMode) {
            router.push(`/playlist/${encodeURIComponent(item.id)}`);
          }
        }}
        style={[
          styles.row,
          {
            backgroundColor: theme.colors.surface,
            borderBottomColor: theme.colors.separator,
            borderBottomWidth: isLast ? 0 : StyleSheet.hairlineWidth,
          },
        ]}
      >
        {editMode ? (
          !item.isBuiltIn ? (
            <TouchableOpacity
              onPress={() => handleDelete(item)}
              hitSlop={6}
              style={{ marginRight: 12 }}
              accessibilityRole="button"
              accessibilityLabel={`Delete ${item.name}`}
            >
              <Ionicons
                name="remove-circle"
                size={23}
                color={theme.colors.destructive}
              />
            </TouchableOpacity>
          ) : (
            <View
              accessible
              accessibilityLabel="Built-in playlist, cannot be deleted"
              style={{ width: 23, marginRight: 12, alignItems: 'center' }}
            >
              <Ionicons
                name="lock-closed-outline"
                size={16}
                color={theme.colors.textTertiary}
              />
            </View>
          )
        ) : (
          <View
            style={[
              styles.iconBox,
              { backgroundColor: theme.colors.accentSubtle },
            ]}
          >
            <Ionicons
              name={(item.icon as keyof typeof Ionicons.glyphMap) || 'list-outline'}
              size={18}
              color={theme.colors.accent}
            />
          </View>
        )}

        <View style={styles.textCol}>
          <Text numberOfLines={1} style={[styles.name, { color: theme.colors.text }]}>
            {item.name}
          </Text>
          <Text
            numberOfLines={1}
            style={[styles.subtitle, { color: theme.colors.textSecondary }]}
          >
            {subline}
          </Text>
        </View>

        {editMode ? (
          <View style={styles.editActions}>
            <TouchableOpacity
              onPress={() =>
                router.push(`/playlist/editor?id=${encodeURIComponent(item.id)}`)
              }
              style={styles.smallBtn}
              accessibilityRole="button"
              accessibilityLabel={`Edit ${item.name}`}
            >
              <Ionicons name="settings-outline" size={18} color={theme.colors.accent} />
            </TouchableOpacity>
            <TouchableOpacity
              onPress={() => handleMove(sectionList, sectionIdx, -1)}
              disabled={sectionIdx <= 0}
              style={styles.smallBtn}
              accessibilityRole="button"
              accessibilityLabel={`Move ${item.name} up`}
            >
              <Ionicons
                name="chevron-up"
                size={18}
                color={sectionIdx <= 0 ? theme.colors.textTertiary : theme.colors.accent}
              />
            </TouchableOpacity>
            <TouchableOpacity
              onPress={() => handleMove(sectionList, sectionIdx, 1)}
              disabled={sectionIdx >= sectionList.length - 1}
              style={styles.smallBtn}
              accessibilityRole="button"
              accessibilityLabel={`Move ${item.name} down`}
            >
              <Ionicons
                name="chevron-down"
                size={18}
                color={
                  sectionIdx >= sectionList.length - 1
                    ? theme.colors.textTertiary
                    : theme.colors.accent
                }
              />
            </TouchableOpacity>
          </View>
        ) : (
          <Ionicons
            name="chevron-forward"
            size={18}
            color={theme.colors.textTertiary}
          />
        )}
      </TouchableOpacity>
    );
  };

  const showingEmptySection = showEmpty || editMode || playable.length === 0;
  const canToggleEmpty = empty.length > 0 && playable.length > 0 && !editMode;

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.groupedBackground }}
      contentContainerStyle={[{ paddingBottom: 48 }, sidePadding]}
    >
      {/* Top centered Downcast "Create New Playlist" button */}
      <TouchableOpacity
        activeOpacity={0.65}
        onPress={() => router.push('/playlist/editor')}
        accessibilityRole="button"
        style={styles.createTopBtn}
      >
        <Text style={[styles.createTopText, { color: theme.colors.accent }]}>
          Create New Playlist
        </Text>
      </TouchableOpacity>

      {/* PLAYABLE section */}
      {playable.length > 0 ? (
        <View style={styles.sectionBlock}>
          <Text style={[styles.sectionHeader, { color: theme.colors.textSecondary }]}>
            PLAYABLE
          </Text>
          <View
            style={[
              styles.groupCard,
              {
                backgroundColor: theme.colors.surface,
                borderTopColor: theme.colors.separator,
                borderBottomColor: theme.colors.separator,
              },
            ]}
          >
            {playable.map((pl, idx) =>
              renderPlaylistRow(pl, playable, idx, idx === playable.length - 1)
            )}
          </View>
        </View>
      ) : null}

      {/* EMPTY section (revealed by the footer toggle or Edit mode) */}
      {showingEmptySection && empty.length > 0 ? (
        <View style={styles.sectionBlock}>
          <Text style={[styles.sectionHeader, { color: theme.colors.textSecondary }]}>
            EMPTY
          </Text>
          <View
            style={[
              styles.groupCard,
              {
                backgroundColor: theme.colors.surface,
                borderTopColor: theme.colors.separator,
                borderBottomColor: theme.colors.separator,
              },
            ]}
          >
            {empty.map((pl, idx) =>
              renderPlaylistRow(pl, empty, idx, idx === empty.length - 1)
            )}
          </View>
        </View>
      ) : null}

      <PlaylistsFooter
        totalCount={orderedPlaylists.length}
        emptyCount={empty.length}
        canToggleEmpty={canToggleEmpty}
        showingEmpty={showEmpty}
        onToggleEmpty={() => setShowEmpty((v) => !v)}
        theme={theme}
      />
    </ScrollView>
  );
}

/** Says what a tap does while empty playlists can be hidden; otherwise shows the count. */
function PlaylistsFooter({
  totalCount,
  emptyCount,
  canToggleEmpty,
  showingEmpty,
  onToggleEmpty,
  theme,
}: {
  totalCount: number;
  emptyCount: number;
  canToggleEmpty: boolean;
  showingEmpty: boolean;
  onToggleEmpty: () => void;
  theme: PineTheme;
}) {
  if (!canToggleEmpty) {
    return (
      <View style={styles.footerSummary}>
        <Text style={[styles.footerCount, { color: theme.colors.textSecondary }]}>
          {totalCount} Playlist{totalCount === 1 ? '' : 's'}
        </Text>
      </View>
    );
  }
  return (
    <TouchableOpacity
      activeOpacity={0.65}
      onPress={onToggleEmpty}
      accessibilityRole="button"
      style={styles.footerSummary}
    >
      <Text style={[styles.footerCount, { color: theme.colors.accent }]}>
        {emptyPlaylistsToggleLabel(emptyCount, showingEmpty)}
      </Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  headerBtnLeft: { paddingHorizontal: 14, paddingVertical: 6 },
  headerActionText: { fontSize: 16.5 },
  createTopBtn: {
    alignItems: 'center',
    paddingVertical: 18,
  },
  createTopText: {
    fontSize: 16.5,
    fontWeight: '400',
  },
  sectionBlock: {
    marginBottom: 14,
  },
  sectionHeader: {
    ...PINE_TYPOGRAPHY.sectionHeading,
    paddingHorizontal: 16,
    marginBottom: 6,
  },
  groupCard: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 13,
  },
  iconBox: {
    width: 32,
    height: 32,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 12,
  },
  textCol: { flex: 1, marginRight: 8 },
  name: { fontSize: 17, fontWeight: '400' },
  subtitle: { fontSize: 13, marginTop: 3 },
  editActions: { flexDirection: 'row', alignItems: 'center' },
  smallBtn: { padding: 6 },
  footerSummary: {
    alignItems: 'center',
    paddingVertical: 22,
  },
  footerCount: {
    fontSize: 17,
    fontWeight: '400',
  },
});
